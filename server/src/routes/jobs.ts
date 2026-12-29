import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { HttpError, requireUser } from '../http/auth.js';
import { AlertDto, IdParams, JobDto, JobStatusDto, Paging, toAlertDto, toJobDto } from '../http/dto.js';
import { alertsFor, resolveAlerts } from '../inventory/alerts.js';
import { NotFoundError } from '../inventory/service.js';

export const jobRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, queue, posting } = s;
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/jobs',
      {
        schema: {
          operationId: 'listJobs',
          tags: ['jobs'],
          querystring: Paging.extend({
            status: JobStatusDto.optional(),
            type: z.string().optional(),
            accountId: z.uuid().optional(),
            itemId: z.uuid().optional(),
          }),
          response: { 200: z.array(JobDto) },
        },
      },
      async (req) => {
        const { status, type, accountId, itemId, limit, offset } = req.query;
        // Notifications are about what is listed here already.
        let q = db.selectFrom('job').selectAll().where('type', '!=', 'push');
        if (status) q = q.where('status', '=', status);
        if (type) q = q.where('type', '=', type);
        if (accountId) q = q.where('account_id', '=', accountId);
        if (itemId) q = q.where('item_id', '=', itemId);
        return (await q.orderBy('created_at', 'desc').orderBy('id').limit(limit).offset(offset).execute()).map(toJobDto);
      },
    );

    app.get(
      '/jobs/:id',
      { schema: { operationId: 'getJob', tags: ['jobs'], params: IdParams, response: { 200: JobDto } } },
      async (req) => {
        const j = await db.selectFrom('job').selectAll().where('id', '=', req.params.id).executeTakeFirst();
        if (!j) throw new NotFoundError('job');
        return toJobDto(j);
      },
    );

    app.post(
      '/jobs/:id/retry',
      { schema: { operationId: 'retryJob', tags: ['jobs'], params: IdParams, response: { 200: JobDto } } },
      async (req) => {
        const failed = await db.selectFrom('job').selectAll().where('id', '=', req.params.id).executeTakeFirst();
        if (failed?.type === 'post_listing' && failed.item_id && failed.account_id) {
          const account = await db.selectFrom('marketplace_account').selectAll().where('id', '=', failed.account_id).executeTakeFirstOrThrow();
          if ((await posting.failures(account)).get(failed.item_id)?.mayBeUp) {
            throw new HttpError(409, 'It may be up already. Look under "To fix" first.');
          }
          await posting.forgetFailures([failed.item_id], failed.account_id);
        }
        if (failed?.type === 'delist' && failed.listing_id) {
          const about = await db
            .selectFrom('listing')
            .innerJoin('item', 'item.id', 'listing.item_id')
            .select(['item.status', 'item.quantity', 'listing.told_sale_id'])
            .where('listing.id', '=', failed.listing_id)
            .executeTakeFirst();
          if (failed.payload.reason === 'sold_elsewhere' && about?.status === 'active' && about.quantity > 0 && !about.told_sale_id) {
            throw new HttpError(409, 'The item is for sale again, so its listing stays up.');
          }
          // A newer sale asked for the same.
          const waiting = await queue.hurry(`delist:${failed.listing_id}`);
          if (waiting && waiting.id !== failed.id) {
            await resolveAlerts(db, { kinds: ['delist_failed'], listingId: failed.listing_id });
            return toJobDto(waiting);
          }
        }
        const j = await queue.retry(req.params.id);
        if (!j) throw new HttpError(409, 'Only failed or cancelled jobs can be retried');
        // If it fails again, there is a new alert.
        if (j.type === 'delist' && j.listing_id) await resolveAlerts(db, { kinds: ['delist_failed'], listingId: j.listing_id });
        return toJobDto(j);
      },
    );

    app.post(
      '/jobs/:id/cancel',
      { schema: { operationId: 'cancelJob', tags: ['jobs'], params: IdParams, response: { 200: JobDto } } },
      async (req) => {
        const j = await queue.cancel(req.params.id);
        if (!j) throw new HttpError(409, 'Only queued or running jobs can be cancelled, and not while a listing is being published');
        return toJobDto(j);
      },
    );

    app.get(
      '/alerts',
      {
        schema: {
          operationId: 'listAlerts',
          tags: ['alerts'],
          querystring: Paging.extend({ limit: Paging.shape.limit.default(200), includeResolved: z.stringbool().default(false) }),
          response: { 200: z.array(AlertDto) },
        },
      },
      async (req) => {
        let q = db.selectFrom('alert').selectAll().where(alertsFor(req.user));
        if (!req.query.includeResolved) q = q.where('resolved_at', 'is', null);
        const { limit, offset } = req.query;
        return (await q.orderBy('created_at', 'desc').orderBy('id').limit(limit).offset(offset).execute()).map(toAlertDto);
      },
    );

    app.post(
      '/alerts/:id/resolve',
      { schema: { operationId: 'resolveAlert', tags: ['alerts'], params: IdParams, response: { 200: AlertDto } } },
      async (req) => {
        const a = await db
          .updateTable('alert')
          .set({ resolved_at: new Date() })
          .where('id', '=', req.params.id)
          .returningAll()
          .executeTakeFirst();
        if (!a) throw new NotFoundError('alert');
        return toAlertDto(a);
      },
    );
  };
