import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { Account, AppUser, Worker } from '../db/schema.js';
import { hashToken } from '../lib/crypto.js';

export const SESSION_COOKIE = 'ov_session';

declare module 'fastify' {
  interface FastifyRequest {
    user: Pick<AppUser, 'id' | 'email' | 'name' | 'is_admin'> | null;
    worker: Worker | null;
    /** Loaded by the sign-in route before it upgrades to a WebSocket. */
    account: Account | null;
  }
}

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function bearerToken(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7).trim() || null;
  const cookie = req.headers.cookie;
  if (cookie) {
    for (const part of cookie.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === SESSION_COOKIE) return decodeURIComponent(v.join('='));
    }
  }
  return null;
}

/**
 * Refuse requests another website makes from the user's browser. SameSite cookies don't cover
 * this alone: other subdomains count as the same site, and WebSockets get no CORS check.
 */
export function requireSameOrigin(config: Pick<Config, 'NODE_ENV' | 'PUBLIC_URL'>) {
  const publicHost = config.PUBLIC_URL ? new URL(config.PUBLIC_URL).host : null;
  return async (req: FastifyRequest): Promise<void> => {
    const origin = req.headers.origin;
    // Only browsers send it. In development the app runs on another port.
    if (origin === undefined || config.NODE_ENV === 'development') return;
    const host = URL.canParse(origin) ? new URL(origin).host : null;
    if (!host || (host !== req.host && host !== publicHost)) {
      throw new HttpError(403, 'Wrong origin. If OpenVend is behind a proxy, set PUBLIC_URL to the address you open.');
    }
  };
}

/** preHandler: an app user (session token in the Authorization header or the cookie). */
export function requireUser(db: Database) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const token = bearerToken(req);
    if (!token || !token.startsWith('ovs_')) throw new HttpError(401, 'Not logged in');
    const row = await db
      .selectFrom('session')
      .innerJoin('app_user', 'app_user.id', 'session.user_id')
      .select(['session.id as session_id', 'app_user.id', 'app_user.email', 'app_user.name', 'app_user.is_admin', 'session.last_used_at'])
      .where('session.token_hash', '=', hashToken(token))
      .where('session.expires_at', '>', new Date())
      .executeTakeFirst();
    if (!row) throw new HttpError(401, 'Session expired');
    // Touch at most once a minute.
    if (Date.now() - row.last_used_at.getTime() > 60_000) {
      await db.updateTable('session').set({ last_used_at: new Date() }).where('id', '=', row.session_id).execute();
    }
    req.user = { id: row.id, email: row.email, name: row.name, is_admin: row.is_admin };
  };
}

export function requireAdmin(db: Database) {
  const user = requireUser(db);
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await user(req, reply);
    if (!req.user?.is_admin) throw new HttpError(403, 'Admins only');
  };
}

/** preHandler: a browser worker or extension (worker token). */
export function requireWorker(db: Database, bundledHash: string | null) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const token = bearerToken(req);
    if (!token || !token.startsWith('ovw_')) throw new HttpError(401, 'Worker token required');
    const hash = hashToken(token);
    const find = () => db.selectFrom('worker').selectAll().where('token_hash', '=', hash).executeTakeFirst();
    let worker = await find();
    if (!worker && hash === bundledHash) {
      await db
        .insertInto('worker')
        .values({ name: 'Built-in worker', kind: 'browser', token_hash: hash })
        .onConflict((oc) => oc.column('token_hash').doNothing())
        .execute();
      worker = await find();
    }
    if (!worker || worker.revoked_at) throw new HttpError(401, 'Unknown or revoked worker token');
    req.worker = worker;
  };
}
