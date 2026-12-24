import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { AuthorizationResponseError } from 'openid-client';
import { z } from 'zod';
import type { Services } from '../app.js';
import type { AppUser } from '../db/schema.js';
import { HttpError, readCookie, requireAdmin, setCookie, startSession } from '../http/auth.js';
import { Ok } from '../http/dto.js';
import type { LoginLimiter } from '../http/login-limiter.js';
import { page } from '../http/page.js';
import { type Identity, baseUrl } from '../login/provider.js';
import { SessionDto, toUserDto } from './auth.js';

/*
 * Logging in through an OpenID Connect provider (docs/openid.md):
 *
 *   browser  GET /auth/oidc/login     → the provider, with a sealed cookie that remembers this attempt
 *            GET /auth/oidc/callback  → checks both, starts a session, opens the app
 *
 * The phone app does this in a browser window, which can't hand it a cookie. It passes a challenge
 * to /login; /callback then returns to the app with a short-lived code instead of a session, and
 * /redeem trades it for one. Only the app has the verifier behind the challenge, so the code is
 * useless to anyone who sees or intercepts it.
 */

const COOKIE = 'ov_login';
const COOKIE_PATH = '/api/auth/oidc';
const ATTEMPT_MS = 15 * 60_000;
const CODE_MS = 2 * 60_000;
/** The phone app's own address, registered in app/android. */
const APP_URL = 'io.github.cirkuitnet.openvend://login';

const Attempt = z.object({
  kind: z.literal('login-attempt'),
  expires: z.number(),
  redirectUri: z.string(),
  checks: z.object({ state: z.string(), nonce: z.string(), verifier: z.string() }),
  /** The phone app is waiting, and this is the hash of its secret. */
  appChallenge: z.string().optional(),
  /** Where in the web app to go afterwards. */
  from: z.string().optional(),
});

const AppCode = z.object({
  kind: z.literal('app-code'),
  expires: z.number(),
  userId: z.string(),
  challenge: z.string(),
});

/** Reasons the app can explain. It has the words for them. */
type Failure =
  | 'cancelled'
  | 'expired'
  | 'unreachable'
  | 'too_many'
  | 'unverified'
  | 'unknown_user'
  | 'other_account'
  | 'failed';

class LoginFailure extends Error {
  constructor(
    readonly reason: Failure,
    detail: string,
  ) {
    super(detail);
  }
}

const SettingsDto = z
  .object({
    /** To register with the provider. */
    redirectUrl: z.url(),
    provider: z
      .object({ name: z.string(), issuer: z.string(), clientId: z.string(), passwordsHomeOnly: z.boolean() })
      .nullable(),
  })
  .meta({ id: 'LoginProviderSettings' });

export const oidcRoutes =
  (s: Services, limiter: LoginLimiter): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, sealer, loginProviders } = s;

    const seal = (value: z.infer<typeof Attempt> | z.infer<typeof AppCode>) => sealer.seal(value).toString('base64url');
    function unseal<T extends { expires: number }>(schema: z.ZodType<T>, sealed: string | null): T | null {
      if (!sealed) return null;
      try {
        const value = schema.parse(sealer.open(Buffer.from(sealed, 'base64url')));
        return value.expires > Date.now() ? value : null;
      } catch {
        return null; // Not ours, or damaged.
      }
    }

    /** Send someone who couldn't log in back to where they came from, with the reason. */
    function fail(reason: Failure, attempt: Pick<z.infer<typeof Attempt>, 'appChallenge' | 'from'>, reply: FastifyReply) {
      const query = new URLSearchParams({ error: reason });
      if (attempt.appChallenge) return backToApp(query, reply);
      if (attempt.from) query.set('from', attempt.from);
      return reply.redirect(`/login?${query}`);
    }

    /** A page instead of a bare redirect: some browsers don't open an app before someone taps. */
    function backToApp(query: URLSearchParams, reply: FastifyReply) {
      return reply
        .type('text/html; charset=utf-8')
        .send(page('Back to OpenVend', 'You can close this window.', { label: 'Open the app', href: `${APP_URL}?${query}` }));
    }

    async function findUser(who: Identity): Promise<AppUser> {
      const linked = await db
        .selectFrom('app_user')
        .selectAll()
        .where('oidc_issuer', '=', who.issuer)
        .where('oidc_subject', '=', who.subject)
        .executeTakeFirst();
      if (linked) return linked;
      if (!who.email || !who.emailVerified) {
        throw new LoginFailure('unverified', `The provider doesn't say that ${who.email ?? 'an email address'} is verified`);
      }
      // One statement, so that two first logins at once can't both link.
      const updated = await db
        .updateTable('app_user')
        .set({ oidc_issuer: who.issuer, oidc_subject: who.subject })
        .where((eb) => eb(eb.fn('lower', ['email']), '=', who.email!.toLowerCase()))
        .where((eb) => eb.or([eb('oidc_issuer', 'is', null), eb('oidc_issuer', '!=', who.issuer)]))
        .returningAll()
        .executeTakeFirst();
      if (updated) return updated;
      const taken = await db
        .selectFrom('app_user')
        .select('id')
        .where((eb) => eb(eb.fn('lower', ['email']), '=', who.email!.toLowerCase()))
        .executeTakeFirst();
      if (taken) throw new LoginFailure('other_account', `${who.email} is linked to another account at the provider`);
      throw new LoginFailure('unknown_user', `No user has the email address ${who.email}`);
    }

    app.get(
      '/auth/oidc/login',
      {
        schema: {
          hide: true, // For browsers to open, not for API clients.
          querystring: z.object({
            /** From the phone app: base64url SHA-256 of a random verifier. */
            challenge: z.string().regex(/^[\w-]{43}$/).optional(),
            from: z.string().max(500).optional(),
          }),
        },
      },
      async (req, reply) => {
        reply.header('cache-control', 'no-store');
        const { challenge: appChallenge, from } = req.query;
        const provider = await loginProviders.get();
        if (!provider) return fail('failed', { appChallenge, from }, reply);
        const redirectUri = `${baseUrl(s.config, req)}${COOKIE_PATH}/callback`;
        try {
          const { url, checks } = await loginProviders.authorizeUrl(provider, redirectUri);
          const attempt = seal({ kind: 'login-attempt', expires: Date.now() + ATTEMPT_MS, redirectUri, checks, appChallenge, from });
          setCookie(s.config, req, reply, { name: COOKIE, value: attempt, path: COOKIE_PATH, maxAge: ATTEMPT_MS / 1000 });
          return reply.redirect(url);
        } catch (err) {
          req.log.error({ err }, 'login provider unreachable');
          return fail('unreachable', { appChallenge, from }, reply);
        }
      },
    );

    app.get(
      '/auth/oidc/callback',
      // The login provider sends the browser back here.
      { schema: { hide: true } },
      async (req, reply) => {
        reply.header('cache-control', 'no-store');
        const attempt = unseal(Attempt, readCookie(req, COOKIE));
        setCookie(s.config, req, reply, { name: COOKIE, value: '', path: COOKIE_PATH, maxAge: 0 });
        const provider = await loginProviders.get();
        if (!attempt || !provider) return fail('expired', {}, reply);
        try {
          const succeeded = limiter.attempt(req.ip);
          const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
          const who = await loginProviders.identify(provider, new URL(query, attempt.redirectUri), attempt.checks);
          const user = await findUser(who);
          succeeded();
          if (attempt.appChallenge) {
            const code = seal({ kind: 'app-code', expires: Date.now() + CODE_MS, userId: user.id, challenge: attempt.appChallenge });
            return backToApp(new URLSearchParams({ code }), reply);
          }
          await startSession(s, user.id, req, reply);
          // The app's router goes on from there, and checks `from`.
          return reply.redirect(`/login${attempt.from ? `?${new URLSearchParams({ from: attempt.from })}` : ''}`);
        } catch (err) {
          let reason: Failure = 'failed';
          if (err instanceof LoginFailure) reason = err.reason;
          else if (err instanceof HttpError) reason = 'too_many';
          else if (err instanceof AuthorizationResponseError && err.error === 'access_denied') reason = 'cancelled';
          req.log.warn({ err, reason }, 'login through the provider failed');
          return fail(reason, attempt, reply);
        }
      },
    );

    app.post(
      '/auth/oidc/redeem',
      {
        schema: {
          operationId: 'redeemLoginCode',
          tags: ['auth'],
          description: 'The phone app trades the code from the browser for a session.',
          body: z.object({ code: z.string().max(2000), verifier: z.string().min(43).max(128) }),
          response: { 200: SessionDto },
        },
      },
      async (req, reply) => {
        const code = unseal(AppCode, req.body.code);
        const challenge = createHash('sha256').update(req.body.verifier).digest('base64url');
        const user =
          code?.challenge === challenge
            ? await db.selectFrom('app_user').selectAll().where('id', '=', code.userId).executeTakeFirst()
            : null;
        if (!user) throw new HttpError(400, 'That took too long, or was started on another device. Sign in again.');
        return { token: await startSession(s, user.id, req, reply), user: toUserDto(user) };
      },
    );

    const settings = async (req: FastifyRequest): Promise<z.infer<typeof SettingsDto>> => {
      const p = await loginProviders.get();
      return {
        redirectUrl: `${baseUrl(s.config, req)}${COOKIE_PATH}/callback`,
        provider: p && { name: p.name, issuer: p.issuer, clientId: p.client_id, passwordsHomeOnly: p.passwords_home_only },
      };
    };

    app.get(
      '/login-provider',
      {
        schema: { operationId: 'getLoginProvider', tags: ['auth'], response: { 200: SettingsDto } },
        preHandler: requireAdmin(db),
      },
      settings,
    );

    app.put(
      '/login-provider',
      {
        schema: {
          operationId: 'setLoginProvider',
          tags: ['auth'],
          description: 'Let users log in through an OpenID Connect provider. Nobody gets an account by doing so.',
          body: z.object({
            name: z.string().trim().min(1).max(40),
            /** The issuer address, or that of its openid-configuration. */
            issuer: z.url({ protocol: /^https?$/ }).max(500),
            clientId: z.string().trim().min(1).max(500),
            /** Leave out to keep the saved one. */
            clientSecret: z.string().trim().min(1).max(500).optional(),
            passwordsHomeOnly: z.boolean().default(false),
          }),
          response: { 200: SettingsDto },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        const { name, clientId, clientSecret, passwordsHomeOnly } = req.body;
        let issuer: string;
        try {
          issuer = await loginProviders.findIssuer(req.body.issuer);
        } catch (err) {
          req.log.warn({ err }, 'no login provider at that address');
          throw new HttpError(422, `No OpenID provider answered at ${req.body.issuer}. Check the issuer address.`);
        }
        const current = await loginProviders.get();
        // The saved secret belongs to one client at one provider, and must not reach another.
        const keep = current?.issuer === issuer && current.client_id === clientId ? current.client_secret : null;
        const secret = clientSecret ? sealer.seal(clientSecret) : keep;
        if (!secret) throw new HttpError(400, 'Enter the client secret');
        if (passwordsHomeOnly && req.user!.oidc_issuer !== issuer) {
          throw new HttpError(409, `Sign in with ${name} yourself first, so that you know it works.`);
        }
        const values = {
          name,
          issuer,
          client_id: clientId,
          client_secret: secret,
          passwords_home_only: passwordsHomeOnly,
          updated_at: new Date(),
        };
        await db
          .insertInto('login_provider')
          .values(values)
          .onConflict((oc) => oc.column('id').doUpdateSet(values))
          .execute();
        return settings(req);
      },
    );

    app.delete(
      '/login-provider',
      {
        schema: {
          operationId: 'removeLoginProvider',
          tags: ['auth'],
          description: 'Back to passwords only. Devices that are logged in stay logged in.',
          response: { 200: Ok },
        },
        preHandler: requireAdmin(db),
      },
      async () => {
        await db.deleteFrom('login_provider').execute();
        return { ok: true as const };
      },
    );
  };
