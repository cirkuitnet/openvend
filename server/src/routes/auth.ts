import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Services } from '../app.js';
import { HttpError, SESSION_COOKIE, bearerToken, requireAdmin, requireUser } from '../http/auth.js';
import { Ok } from '../http/dto.js';
import { hashPassword, hashToken, newToken, verifyPassword } from '../lib/crypto.js';

const UserDto = z.object({ id: z.uuid(), email: z.string(), name: z.string(), isAdmin: z.boolean() });
const SessionDto = z.object({ token: z.string(), user: UserDto });
const Password = z.string().min(10).max(200);

export const authRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db } = s;

    async function startSession(userId: string, reply: FastifyReply): Promise<string> {
      const token = newToken('ovs');
      await db
        .insertInto('session')
        .values({
          user_id: userId,
          token_hash: hashToken(token),
          expires_at: new Date(Date.now() + s.config.SESSION_TTL_DAYS * 86_400_000),
        })
        .execute();
      const secure = s.config.PUBLIC_URL?.startsWith('https://') ? '; Secure' : '';
      reply.header(
        'set-cookie',
        `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${s.config.SESSION_TTL_DAYS * 86_400}${secure}`,
      );
      return token;
    }

    app.get(
      '/auth/status',
      { schema: { tags: ['auth'], response: { 200: z.object({ setupRequired: z.boolean() }) } } },
      async () => {
        const any = await db.selectFrom('app_user').select('id').limit(1).executeTakeFirst();
        return { setupRequired: !any };
      },
    );

    app.post(
      '/auth/setup',
      {
        schema: {
          tags: ['auth'],
          description: 'Create the first (admin) user. Only works on an empty server.',
          body: z.object({ email: z.email(), name: z.string().min(1).max(100), password: Password }),
          response: { 200: SessionDto },
        },
      },
      async (req, reply) => {
        const user = await db.transaction().execute(async (trx) => {
          // Serialize concurrent setup attempts.
          await sql`LOCK TABLE app_user IN EXCLUSIVE MODE`.execute(trx);
          const any = await trx.selectFrom('app_user').select('id').limit(1).executeTakeFirst();
          if (any) throw new HttpError(409, 'Setup is already done');
          return trx
            .insertInto('app_user')
            .values({
              email: req.body.email,
              name: req.body.name,
              password_hash: await hashPassword(req.body.password),
              is_admin: true,
            })
            .returning(['id', 'email', 'name', 'is_admin'])
            .executeTakeFirstOrThrow();
        });
        const token = await startSession(user.id, reply);
        return { token, user: { id: user.id, email: user.email, name: user.name, isAdmin: user.is_admin } };
      },
    );

    app.post(
      '/auth/login',
      {
        schema: {
          tags: ['auth'],
          body: z.object({ email: z.string(), password: z.string() }),
          response: { 200: SessionDto },
        },
      },
      async (req, reply) => {
        const user = await db
          .selectFrom('app_user')
          .selectAll()
          .where((eb) => eb(eb.fn('lower', ['email']), '=', req.body.email.toLowerCase()))
          .executeTakeFirst();
        // Same work whether or not the user exists, so timing doesn't reveal accounts.
        const ok = await verifyPassword(
          req.body.password,
          user?.password_hash ?? 'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        );
        if (!user || !ok) throw new HttpError(401, 'Wrong email or password');
        const token = await startSession(user.id, reply);
        return { token, user: { id: user.id, email: user.email, name: user.name, isAdmin: user.is_admin } };
      },
    );

    app.post(
      '/auth/logout',
      { schema: { tags: ['auth'], response: { 200: Ok } }, preHandler: requireUser(db) },
      async (req, reply) => {
        const token = bearerToken(req);
        if (token) await db.deleteFrom('session').where('token_hash', '=', hashToken(token)).execute();
        reply.header('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
        return { ok: true as const };
      },
    );

    app.get(
      '/auth/me',
      { schema: { tags: ['auth'], response: { 200: UserDto } }, preHandler: requireUser(db) },
      async (req) => {
        const u = req.user!;
        return { id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin };
      },
    );

    app.get(
      '/users',
      { schema: { tags: ['auth'], response: { 200: z.array(UserDto) } }, preHandler: requireAdmin(db) },
      async () => {
        const users = await db.selectFrom('app_user').select(['id', 'email', 'name', 'is_admin']).orderBy('created_at').execute();
        return users.map((u) => ({ id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin }));
      },
    );

    app.post(
      '/users',
      {
        schema: {
          tags: ['auth'],
          description: 'Add a household member. Everyone shares one inventory.',
          body: z.object({
            email: z.email(),
            name: z.string().min(1).max(100),
            password: Password,
            isAdmin: z.boolean().default(false),
          }),
          response: { 200: UserDto },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        const u = await db
          .insertInto('app_user')
          .values({
            email: req.body.email,
            name: req.body.name,
            password_hash: await hashPassword(req.body.password),
            is_admin: req.body.isAdmin,
          })
          .returning(['id', 'email', 'name', 'is_admin'])
          .executeTakeFirstOrThrow();
        return { id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin };
      },
    );
  };
