import { randomBytes } from 'node:crypto';
import { AdapterError } from '@openvend/contract';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import type { EbayConfig } from '../config.js';
import type { Account } from '../db/schema.js';
import { HttpError, requireUser } from '../http/auth.js';
import { AccountDto, toAccountDto } from '../http/dto.js';
import { resolveAlerts } from '../inventory/alerts.js';
import { sha256Hex } from '../lib/crypto.js';
import { EbayAdapter } from '../marketplaces/ebay/adapter.js';
import { EbayClient } from '../marketplaces/ebay/client.js';
import { authorizeUrl, exchangeCode, parsePastedAuthResponse } from '../marketplaces/ebay/oauth.js';

const STATE_TTL_MS = 30 * 60_000;

/** eBay's challenge: hex SHA-256 of challengeCode + verificationToken + endpoint, in that order. */
export function deletionChallengeResponse(challengeCode: string, verificationToken: string, endpoint: string): string {
  return sha256Hex(challengeCode + verificationToken + endpoint);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1rem}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body></html>`;
}

export const ebayRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, sealer, jobs } = s;

    function config(): EbayConfig {
      if (!s.config.ebay) {
        throw new HttpError(503, 'eBay is not configured: set EBAY_CLIENT_ID, EBAY_CLIENT_SECRET and EBAY_RUNAME');
      }
      return s.config.ebay;
    }

    /** Exchange the code, find out whose account it is, store the tokens, start an import. */
    async function finish(state: string, code: string): Promise<Account> {
      const cfg = config();
      const pending = await db
        .deleteFrom('oauth_state')
        .where('state', '=', state)
        .where('marketplace', '=', 'ebay')
        .returningAll()
        .executeTakeFirst();
      if (!pending || pending.expires_at < new Date()) {
        throw new HttpError(400, 'This eBay sign-in link expired or was already used. Start again from OpenVend.');
      }
      const creds = await exchangeCode(cfg, code, s.fetch);
      const client = new EbayClient(cfg, creds, async () => {}, s.fetch);
      const ebayUserId = await EbayAdapter.whoAmI(client);

      const account = await db.transaction().execute(async (trx) => {
        if (pending.account_id) {
          const target = await trx
            .selectFrom('marketplace_account')
            .selectAll()
            .where('id', '=', pending.account_id)
            .executeTakeFirst();
          if (target?.external_user_id && target.external_user_id !== ebayUserId) {
            throw new HttpError(409, `You signed in to eBay as ${ebayUserId}, but this account is ${target.external_user_id}.`);
          }
        }
        return trx
          .insertInto('marketplace_account')
          .values({
            marketplace: 'ebay',
            label: `eBay: ${ebayUserId}${cfg.env === 'sandbox' ? ' (sandbox)' : ''}`,
            external_user_id: ebayUserId,
            status: 'connected',
            credentials: sealer.seal(creds),
          })
          .onConflict((oc) =>
            oc.columns(['marketplace', 'external_user_id']).doUpdateSet({
              status: 'connected',
              status_reason: null,
              credentials: sealer.seal(creds),
              updated_at: new Date(),
            }),
          )
          .returningAll()
          .executeTakeFirstOrThrow();
      });
      await resolveAlerts(db, { kinds: ['auth_required', 'checkpoint'], accountId: account.id });
      await jobs.enqueueForAccount(account.id, 'import_listings', { priority: 5 });
      await jobs.enqueueForAccount(account.id, 'check_sales');
      return account;
    }

    app.post(
      '/marketplaces/ebay/connect',
      {
        schema: {
          operationId: 'connectEbay',
          tags: ['ebay'],
          description:
            'Start connecting an eBay seller account. Open authorizeUrl in a browser where the seller can sign in to eBay.',
          body: z.object({ accountId: z.uuid().optional() }).default({}),
          response: {
            200: z
              .object({ authorizeUrl: z.url(), state: z.string(), expiresAt: z.iso.datetime({ offset: true }) })
              .meta({ id: 'EbayConnect' }),
          },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const cfg = config();
        const state = randomBytes(24).toString('base64url');
        const expiresAt = new Date(Date.now() + STATE_TTL_MS);
        await db
          .insertInto('oauth_state')
          .values({
            state,
            marketplace: 'ebay',
            user_id: req.user!.id,
            account_id: req.body.accountId ?? null,
            expires_at: expiresAt,
          })
          .execute();
        return { authorizeUrl: authorizeUrl(cfg, state), state, expiresAt: expiresAt.toISOString() };
      },
    );

    // The "auth accepted URL" of the RuName points here when the server has HTTPS.
    app.get(
      '/marketplaces/ebay/oauth/callback',
      {
        schema: {
          operationId: 'ebayOauthCallback',
          tags: ['ebay'],
          description: "eBay redirects here after consent (set as the RuName's auth accepted URL).",
          querystring: z.object({
            code: z.string().optional(),
            state: z.string().optional(),
            error: z.string().optional(),
            error_description: z.string().optional(),
          }),
        },
      },
      async (req, reply) => {
        reply.type('text/html; charset=utf-8');
        const { code, state, error, error_description } = req.query;
        if (error || !code || !state) {
          return reply
            .code(400)
            .send(page('eBay not connected', error_description ?? error ?? 'eBay did not send an authorization code.'));
        }
        try {
          const account = await finish(state, code);
          return reply.send(page('eBay connected', `${account.label} is connected. OpenVend is importing its listings; you can close this window.`));
        } catch (err) {
          const message = err instanceof HttpError || err instanceof AdapterError ? err.message : 'Something went wrong.';
          if (!(err instanceof HttpError)) req.log.error({ err }, 'eBay OAuth callback failed');
          return reply.code(err instanceof HttpError ? err.statusCode : 502).send(page('eBay not connected', message));
        }
      },
    );

    app.post(
      '/marketplaces/ebay/oauth/complete',
      {
        schema: {
          operationId: 'completeEbayConnect',
          tags: ['ebay'],
          description:
            "For servers without HTTPS: leave the RuName on eBay's default success page, then paste the URL of that page (or just the code) here.",
          body: z.object({ response: z.string().min(1).max(4000), state: z.string().optional() }),
          response: { 200: AccountDto },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const parsed = parsePastedAuthResponse(req.body.response);
        if (!parsed) throw new HttpError(400, 'No authorization code in what was pasted');
        let state = parsed.state ?? req.body.state ?? null;
        if (!state) {
          // eBay's default page may drop the state; take this user's latest pending sign-in.
          const latest = await db
            .selectFrom('oauth_state')
            .select('state')
            .where('user_id', '=', req.user!.id)
            .where('marketplace', '=', 'ebay')
            .where('expires_at', '>', new Date())
            .orderBy('created_at', 'desc')
            .executeTakeFirst();
          state = latest?.state ?? null;
        }
        if (!state) throw new HttpError(400, 'No pending eBay sign-in. Start again from OpenVend.');
        return toAccountDto(await finish(state, parsed.code));
      },
    );

    // Marketplace Account Deletion notifications, for servers reachable from the internet.
    // OpenVend stores no data about eBay buyers, so there is nothing to delete: acknowledge.
    const deletion = s.config.ebay?.deletion;
    if (deletion) {
      app.get(
        '/marketplaces/ebay/account-deletion',
        { schema: { tags: ['ebay'], hide: true, querystring: z.object({ challenge_code: z.string().min(1) }) } },
        async (req, reply) =>
          reply
            .type('application/json')
            .send(
              JSON.stringify({
                challengeResponse: deletionChallengeResponse(
                  req.query.challenge_code,
                  deletion.verificationToken,
                  deletion.endpoint,
                ),
              }),
            ),
      );
      app.post(
        '/marketplaces/ebay/account-deletion',
        { schema: { tags: ['ebay'], hide: true } },
        async (req, reply) => {
          req.log.info('eBay marketplace account deletion notification received (no buyer data stored)');
          return reply.code(204).send();
        },
      );
    }
  };
