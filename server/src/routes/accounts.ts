import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { json } from '../db/index.js';
import { HttpError, requireUser } from '../http/auth.js';
import { AccountDto, IdParams, JobDto, Ok, toAccountDto, toJobDto } from '../http/dto.js';
import { NotFoundError } from '../inventory/service.js';

const MarketplaceDto = z.object({
  id: z.string(),
  displayName: z.string(),
  executor: z.enum(['server', 'worker']),
  auth: z.enum(['oauth', 'browser_session']),
  jobTypes: z.array(z.string()),
  salesPollMinutes: z.number(),
  importPollMinutes: z.number(),
});

const ImportRunDto = z.object({
  id: z.uuid(),
  jobId: z.uuid().nullable(),
  complete: z.boolean(),
  stats: z.record(z.string(), z.number()),
  createdAt: z.iso.datetime({ offset: true }),
});

const AccountSettings = z.object({
  salesPollMinutes: z.number().int().min(5).max(10_080).optional(),
  importPollMinutes: z.number().int().min(0).max(10_080).optional(),
});

export const accountRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, registry, jobs } = s;
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/marketplaces',
      {
        schema: {
          tags: ['accounts'],
          description: 'Marketplaces this server can work with. eBay appears only when its API keys are configured.',
          response: { 200: z.array(MarketplaceDto) },
        },
      },
      async () =>
        registry.list().map((d) => ({
          id: d.id,
          displayName: d.displayName,
          executor: d.executor,
          auth: d.auth,
          jobTypes: [...d.jobTypes],
          salesPollMinutes: d.salesPollMinutes,
          importPollMinutes: d.importPollMinutes,
        })),
    );

    app.get(
      '/accounts',
      { schema: { tags: ['accounts'], response: { 200: z.array(AccountDto) } } },
      async () => (await db.selectFrom('marketplace_account').selectAll().orderBy('created_at').execute()).map(toAccountDto),
    );

    app.post(
      '/accounts',
      {
        schema: {
          tags: ['accounts'],
          description:
            'Add an account on a browser-session marketplace (Facebook, ...). The login happens in the worker or extension, never here. OAuth marketplaces use their connect endpoint instead.',
          body: z.object({ marketplace: z.string(), label: z.string().min(1).max(100) }),
          response: { 200: AccountDto },
        },
      },
      async (req) => {
        const d = registry.get(req.body.marketplace);
        if (!d) throw new HttpError(400, `Unknown marketplace ${req.body.marketplace}`);
        if (d.auth !== 'browser_session') throw new HttpError(400, `Connect ${d.displayName} through its OAuth flow`);
        const a = await db
          .insertInto('marketplace_account')
          .values({ marketplace: d.id, label: req.body.label, status: 'connected' })
          .returningAll()
          .executeTakeFirstOrThrow();
        return toAccountDto(a);
      },
    );

    app.patch(
      '/accounts/:id',
      {
        schema: {
          tags: ['accounts'],
          description: 'Rename, pause or resume an account (resume after clearing a checkpoint), or change its polling pace.',
          params: IdParams,
          body: z.object({
            label: z.string().min(1).max(100).optional(),
            status: z.enum(['connected', 'paused']).optional(),
            settings: AccountSettings.optional(),
          }),
          response: { 200: AccountDto },
        },
      },
      async (req) => {
        const current = await db.selectFrom('marketplace_account').selectAll().where('id', '=', req.params.id).executeTakeFirst();
        if (!current) throw new NotFoundError('account');
        if (req.body.status === 'connected' && current.status === 'needs_auth' && registry.get(current.marketplace)?.auth === 'oauth') {
          throw new HttpError(409, 'This account needs to be reconnected through OAuth');
        }
        const a = await db
          .updateTable('marketplace_account')
          .set({
            ...(req.body.label ? { label: req.body.label } : {}),
            ...(req.body.status ? { status: req.body.status, status_reason: null } : {}),
            ...(req.body.settings ? { settings: json({ ...current.settings, ...req.body.settings }) } : {}),
            updated_at: new Date(),
          })
          .where('id', '=', req.params.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        return toAccountDto(a);
      },
    );

    app.delete(
      '/accounts/:id',
      {
        schema: {
          tags: ['accounts'],
          description: 'Disconnect an account. Its listings and jobs are removed; items and sales history stay.',
          params: IdParams,
          response: { 200: Ok },
        },
      },
      async (req) => {
        const r = await db.deleteFrom('marketplace_account').where('id', '=', req.params.id).executeTakeFirst();
        if (!r.numDeletedRows) throw new NotFoundError('account');
        return { ok: true as const };
      },
    );

    for (const [path, type] of [
      ['import', 'import_listings'],
      ['check-sales', 'check_sales'],
    ] as const) {
      app.post(
        `/accounts/:id/${path}`,
        {
          schema: {
            tags: ['accounts', 'import'],
            description:
              type === 'import_listings'
                ? 'Import now: pull every active listing, link or create items, and queue the look-alikes for review.'
                : 'Check for sales now.',
            params: IdParams,
            response: { 200: JobDto },
          },
        },
        async (req) => {
          const r = await jobs.enqueueForAccount(req.params.id, type, { priority: 5 });
          if (!r) throw new HttpError(404, 'Account not found or marketplace cannot do this');
          return toJobDto(r.job);
        },
      );
    }

    app.get(
      '/accounts/:id/imports',
      { schema: { tags: ['accounts', 'import'], params: IdParams, response: { 200: z.array(ImportRunDto) } } },
      async (req) => {
        const runs = await db
          .selectFrom('import_run')
          .selectAll()
          .where('account_id', '=', req.params.id)
          .orderBy('created_at', 'desc')
          .limit(50)
          .execute();
        return runs.map((r) => ({
          id: r.id,
          jobId: r.job_id,
          complete: r.complete,
          stats: r.stats as unknown as Record<string, number>,
          createdAt: r.created_at.toISOString(),
        }));
      },
    );
  };
