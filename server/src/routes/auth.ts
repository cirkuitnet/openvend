import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Services } from '../app.js';
import type { Database } from '../db/index.js';
import { HttpError, SESSION_COOKIE, bearerToken, requireAdmin, requireUser } from '../http/auth.js';
import type { AppUser } from '../db/schema.js';
import { LoginLimiter } from '../http/login-limiter.js';
import { IdParams, Ok } from '../http/dto.js';
import { NotFoundError } from '../inventory/service.js';
import { setupCodeMatches } from '../lib/setup-code.js';
import { hashPassword, hashToken, newToken, verifyPassword } from '../lib/crypto.js';

const UserDto = z
  .object({ id: z.uuid(), email: z.string(), name: z.string(), isAdmin: z.boolean() })
  .meta({ id: 'User' });
const SessionDto = z.object({ token: z.string(), user: UserDto }).meta({ id: 'Session' });
const toUserDto = (u: Pick<AppUser, 'id' | 'email' | 'name' | 'is_admin'>): z.infer<typeof UserDto> => ({
  id: u.id,
  email: u.email,
  name: u.name,
  isAdmin: u.is_admin,
});
const Password = z.string().min(10).max(200);

export const authRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db } = s;
    const limiter = new LoginLimiter();
    const publicUrl = s.config.PUBLIC_URL ? new URL(s.config.PUBLIC_URL) : null;

    async function requireAnotherAdmin(trx: Database, exceptId: string): Promise<void> {
      const other = await trx
        .selectFrom('app_user')
        .select('id')
        .where('is_admin', '=', true)
        .where('id', '!=', exceptId)
        .limit(1)
        .executeTakeFirst();
      if (!other) throw new HttpError(409, 'OpenVend needs at least one admin');
    }

    async function startSession(userId: string, req: FastifyRequest, reply: FastifyReply): Promise<string> {
      const token = newToken('ovs');
      await db
        .insertInto('session')
        .values({
          user_id: userId,
          token_hash: hashToken(token),
          expires_at: new Date(Date.now() + s.config.SESSION_TTL_DAYS * 86_400_000),
        })
        .execute();
      // By request, not by PUBLIC_URL alone: browsers drop Secure cookies on http://, and the same
      // server may also be opened by its address on the home network.
      const https = req.protocol === 'https' || (publicUrl?.protocol === 'https:' && publicUrl.host === req.host);
      const secure = https ? '; Secure' : '';
      reply.header(
        'set-cookie',
        `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${s.config.SESSION_TTL_DAYS * 86_400}${secure}`,
      );
      return token;
    }

    app.get(
      '/auth/status',
      { schema: { operationId: 'getAuthStatus', tags: ['auth'], response: { 200: z.object({ setupRequired: z.boolean() }).meta({ id: 'AuthStatus' }) } } },
      async () => {
        const any = await db.selectFrom('app_user').select('id').limit(1).executeTakeFirst();
        return { setupRequired: !any };
      },
    );

    app.post(
      '/auth/setup',
      {
        schema: {
          operationId: 'setup',
          tags: ['auth'],
          description:
            'Create the first (admin) user. Only works on an empty server, and needs the setup code the server prints to its log.',
          body: z.object({
            setupCode: z.string().max(50),
            email: z.email(),
            name: z.string().min(1).max(100),
            password: Password,
          }),
          response: { 200: SessionDto },
        },
      },
      async (req, reply) => {
        const succeeded = limiter.attempt(req.ip);
        const user = await db.transaction().execute(async (trx) => {
          // Serialize concurrent setup attempts.
          await sql`LOCK TABLE app_user IN EXCLUSIVE MODE`.execute(trx);
          const any = await trx.selectFrom('app_user').select('id').limit(1).executeTakeFirst();
          if (any) throw new HttpError(409, 'Setup is already done');
          if (!setupCodeMatches(s.config.SECRET_KEY, req.body.setupCode)) {
            throw new HttpError(403, "That setup code doesn't match. It is in the server's log.");
          }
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
        succeeded();
        const token = await startSession(user.id, req, reply);
        return { token, user: toUserDto(user) };
      },
    );

    app.post(
      '/auth/login',
      {
        schema: {
          operationId: 'login',
          tags: ['auth'],
          body: z.object({ email: z.string(), password: z.string() }),
          response: { 200: SessionDto },
        },
      },
      async (req, reply) => {
        const succeeded = limiter.attempt(req.ip, req.body.email);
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
        succeeded();
        const token = await startSession(user.id, req, reply);
        return { token, user: toUserDto(user) };
      },
    );

    app.post(
      '/auth/logout',
      { schema: { operationId: 'logout', tags: ['auth'], response: { 200: Ok } }, preHandler: requireUser(db) },
      async (req, reply) => {
        const token = bearerToken(req);
        if (token) await db.deleteFrom('session').where('token_hash', '=', hashToken(token)).execute();
        reply.header('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
        return { ok: true as const };
      },
    );

    app.get(
      '/auth/me',
      { schema: { operationId: 'getMe', tags: ['auth'], response: { 200: UserDto } }, preHandler: requireUser(db) },
      async (req) => {
        return toUserDto(req.user!);
      },
    );

    app.post(
      '/auth/password',
      {
        schema: {
          operationId: 'changePassword',
          tags: ['auth'],
          description: 'Change your own password. Your other devices are signed out.',
          body: z.object({ currentPassword: z.string().max(200), newPassword: Password }),
          response: { 200: Ok },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const userId = req.user!.id;
        const succeeded = limiter.attempt(req.ip, req.user!.email);
        const user = await db.selectFrom('app_user').select('password_hash').where('id', '=', userId).executeTakeFirstOrThrow();
        if (!(await verifyPassword(req.body.currentPassword, user.password_hash))) {
          throw new HttpError(403, 'Your current password is wrong');
        }
        succeeded();
        const passwordHash = await hashPassword(req.body.newPassword);
        await db.transaction().execute(async (trx) => {
          await trx.updateTable('app_user').set({ password_hash: passwordHash }).where('id', '=', userId).execute();
          await trx
            .deleteFrom('session')
            .where('user_id', '=', userId)
            .where('token_hash', '!=', hashToken(bearerToken(req)!))
            .execute();
        });
        return { ok: true };
      },
    );

    app.get(
      '/users',
      { schema: { operationId: 'listUsers', tags: ['auth'], response: { 200: z.array(UserDto) } }, preHandler: requireAdmin(db) },
      async () => {
        const users = await db.selectFrom('app_user').select(['id', 'email', 'name', 'is_admin']).orderBy('created_at').execute();
        return users.map(toUserDto);
      },
    );

    app.post(
      '/users',
      {
        schema: {
          operationId: 'createUser',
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
        return toUserDto(u);
      },
    );

    app.patch(
      '/users/:id',
      {
        schema: {
          operationId: 'updateUser',
          tags: ['auth'],
          description: 'Edit a user. Setting a password signs them out everywhere.',
          params: IdParams,
          body: z.object({
            email: z.email().optional(),
            name: z.string().min(1).max(100).optional(),
            isAdmin: z.boolean().optional(),
            password: Password.optional(),
          }),
          response: { 200: UserDto },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        const { email, name, isAdmin, password } = req.body;
        const passwordHash = password ? await hashPassword(password) : null;
        return db.transaction().execute(async (trx) => {
          // Two admins demoting each other at once must not leave nobody in charge.
          await sql`LOCK TABLE app_user IN EXCLUSIVE MODE`.execute(trx);
          const current = await trx.selectFrom('app_user').selectAll().where('id', '=', req.params.id).executeTakeFirst();
          if (!current) throw new NotFoundError('user');
          if (isAdmin === false && current.is_admin) await requireAnotherAdmin(trx, current.id);
          const updated = await trx
            .updateTable('app_user')
            .set({
              email: email ?? current.email,
              name: name ?? current.name,
              is_admin: isAdmin ?? current.is_admin,
              password_hash: passwordHash ?? current.password_hash,
            })
            .where('id', '=', current.id)
            .returning(['id', 'email', 'name', 'is_admin'])
            .executeTakeFirstOrThrow();
          if (passwordHash) await trx.deleteFrom('session').where('user_id', '=', current.id).execute();
          return toUserDto(updated);
        });
      },
    );

    app.delete(
      '/users/:id',
      {
        schema: {
          operationId: 'deleteUser',
          tags: ['auth'],
          description: 'Remove a user and sign them out. The shared inventory is not affected.',
          params: IdParams,
          response: { 200: Ok },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        if (req.params.id === req.user!.id) throw new HttpError(409, "You can't remove yourself");
        await db.transaction().execute(async (trx) => {
          await sql`LOCK TABLE app_user IN EXCLUSIVE MODE`.execute(trx);
          const current = await trx.selectFrom('app_user').select(['id', 'is_admin']).where('id', '=', req.params.id).executeTakeFirst();
          if (!current) throw new NotFoundError('user');
          if (current.is_admin) await requireAnotherAdmin(trx, current.id);
          await trx.deleteFrom('app_user').where('id', '=', current.id).execute();
        });
        return { ok: true };
      },
    );
  };
