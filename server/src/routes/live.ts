import type { FastifyPluginAsyncZod, ZodTypeProvider } from 'fastify-type-provider-zod';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../app.js';
import { HttpError, requireUser, requireWorker } from '../http/auth.js';
import { IdParams } from '../http/dto.js';
import { NotFoundError } from '../inventory/service.js';

/** WebSockets for signing in to a browser-session marketplace. Messages: packages/contract/src/live.ts. */
export const liveRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (plain) => {
    const app = plain.withTypeProvider<ZodTypeProvider>();

    /**
     * Browsers send cookies with cross-site WebSockets and apply no CORS to them, so another
     * site could otherwise ride on the session.
     */
    const sameOrigin = async (req: FastifyRequest) => {
      const origin = req.headers.origin;
      if (!origin || s.config.NODE_ENV === 'development') return;
      const allowed = [req.host, ...(s.config.PUBLIC_URL ? [new URL(s.config.PUBLIC_URL).host] : [])];
      if (!URL.canParse(origin) || !allowed.includes(new URL(origin).host)) throw new HttpError(403, 'Wrong origin');
    };

    app.get(
      '/accounts/:id/sign-in',
      {
        websocket: true,
        schema: {
          hide: true,
          params: IdParams,
          querystring: z.object({
            width: z.coerce.number().int().min(1).max(10_000).default(1024),
            height: z.coerce.number().int().min(1).max(10_000).default(700),
          }),
        },
        preHandler: [
          sameOrigin,
          requireUser(s.db),
          async (req) => {
            const account = await s.db
              .selectFrom('marketplace_account')
              .selectAll()
              .where('id', '=', (req.params as { id: string }).id)
              .executeTakeFirst();
            if (!account) throw new NotFoundError('account');
            if (s.registry.get(account.marketplace)?.auth !== 'browser_session') {
              throw new HttpError(400, 'This marketplace has its own sign-in');
            }
            req.account = account;
          },
        ],
      },
      (socket, req) => s.signIns.connectViewer(socket, req.account!, req.user!.id, req.query),
    );

    app.get(
      '/worker/live',
      { websocket: true, schema: { hide: true }, preHandler: requireWorker(s.db, s.bundledWorkerHash) },
      (socket, req) => s.signIns.connectWorker(socket, req.worker!),
    );
  };
