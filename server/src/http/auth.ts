import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { Account, AppUser, Worker } from '../db/schema.js';
import { hashToken, newToken } from '../lib/crypto.js';

/**
 * Browsers share cookies between the ports of one address. With the same name, logging in to a dev
 * instance would log you out of the real one next to it.
 */
export const sessionCookie = (config: Pick<Config, 'dev'>): string => (config.dev ? 'ov_session_dev' : 'ov_session');

/** What a worker in dev mode sends along. It uses a stand-in for each marketplace, not the real one. */
const MODE_HEADER = 'x-openvend-mode';

declare module 'fastify' {
  interface FastifyInstance {
    sessionCookie: string;
  }
  interface FastifyRequest {
    user: Pick<AppUser, 'id' | 'email' | 'name' | 'is_admin' | 'oidc_issuer'> | null;
    /** The user's login on this device. */
    sessionId: string | null;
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

/** By request, not by PUBLIC_URL alone: the same server may also be opened by its address on the home network. */
function isHttps(req: FastifyRequest, publicUrl: string | undefined): boolean {
  if (req.protocol === 'https') return true;
  const url = publicUrl ? new URL(publicUrl) : null;
  return url?.protocol === 'https:' && url.host === req.host;
}

export function setCookie(
  config: Pick<Config, 'PUBLIC_URL'>,
  req: FastifyRequest,
  reply: FastifyReply,
  cookie: { name: string; value: string; path: string; maxAge: number },
): void {
  // Browsers drop Secure cookies on http://.
  const secure = isHttps(req, config.PUBLIC_URL) ? '; Secure' : '';
  reply.header(
    'set-cookie',
    `${cookie.name}=${cookie.value}; Path=${cookie.path}; HttpOnly; SameSite=Lax; Max-Age=${cookie.maxAge}${secure}`,
  );
}

export function readCookie(req: FastifyRequest, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

/** Log this device in. Browsers use the cookie, the phone app the token. */
export async function startSession(
  s: { db: Database; config: Config },
  userId: string,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<string> {
  const token = newToken('ovs');
  const maxAge = s.config.SESSION_TTL_DAYS * 86_400;
  await s.db
    .insertInto('session')
    .values({ user_id: userId, token_hash: hashToken(token), expires_at: new Date(Date.now() + maxAge * 1000) })
    .execute();
  setCookie(s.config, req, reply, { name: sessionCookie(s.config), value: token, path: '/', maxAge });
  return token;
}

export function bearerToken(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7).trim() || null;
  return readCookie(req, req.server.sessionCookie);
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
      .select(['session.id as session_id', 'app_user.id', 'app_user.email', 'app_user.name', 'app_user.is_admin', 'app_user.oidc_issuer', 'session.last_used_at'])
      .where('session.token_hash', '=', hashToken(token))
      .where('session.expires_at', '>', new Date())
      .executeTakeFirst();
    if (!row) throw new HttpError(401, 'Session expired');
    // Touch at most once a minute.
    if (Date.now() - row.last_used_at.getTime() > 60_000) {
      await db.updateTable('session').set({ last_used_at: new Date() }).where('id', '=', row.session_id).execute();
    }
    req.sessionId = row.session_id;
    req.user = { id: row.id, email: row.email, name: row.name, is_admin: row.is_admin, oidc_issuer: row.oidc_issuer };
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
export function requireWorker(s: { db: Database; config: Pick<Config, 'dev'>; bundledWorkerHash: string | null }) {
  const { db, bundledWorkerHash: bundledHash } = s;
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    // Test data must not reach a real marketplace, nor a stand-in's listings a real inventory.
    if ((req.headers[MODE_HEADER] === 'dev') !== s.config.dev) {
      throw new HttpError(403, s.config.dev ? 'This server is in dev mode. Set OPENVEND_MODE=dev on the worker too' : "This worker is in dev mode, and the server isn't");
    }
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
