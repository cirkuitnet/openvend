import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { json } from '../db/index.js';
import type { Account } from '../db/schema.js';
import { HttpError, requireUser } from '../http/auth.js';
import { AccountDto, HoursDto, IdParams, type ImportProgress, JobDto, Ok, toAccountDto, toJobDto } from '../http/dto.js';
import { resolveAlerts } from '../inventory/alerts.js';
import { NotFoundError } from '../inventory/service.js';
import { EbayPostingSettings } from '../marketplaces/ebay/listing.js';
import { canChooseTakeDown, takeDownOn, workerCan } from '../inventory/take-down.js';
import { ASKED_FOR, BATCH_RETRY_MS, afterQuiet, detailsDoneAt, finishDate, nextBatchAt, pacingOf } from '../jobs/pacing.js';

const ImportRunDto = z.object({
  id: z.uuid(),
  jobId: z.uuid().nullable(),
  complete: z.boolean(),
  stats: z.record(z.string(), z.number()),
  createdAt: z.iso.datetime({ offset: true }),
}).meta({ id: 'ImportRun' });

const AccountSettings = z.object({
  salesPollMinutes: z.number().int().min(5).max(10_080).optional(),
  importPollMinutes: z.number().int().min(0).max(10_080).optional(),
  /** Browser marketplaces: how many more listings the first import reads each day. 0: all in one visit. */
  listingsPerDay: z.number().int().min(0).max(2000).optional(),
  /** Browser marketplaces: hours, server time, without visits. Null: none. */
  quietHours: HoursDto.nullable().optional(),
  /** Put items up here. Off until someone switches it on. */
  listItems: z.boolean().optional(),
  /** eBay: how its listings are shipped, paid and returned (business policies), and where items ship from. */
  ebay: EbayPostingSettings.optional(),
  /** Mercari: how its listings ship. Absent: a label from Mercari that the seller pays for, as its form starts out. */
  mercari: z.object({ freeShipping: z.boolean().optional(), ownLabel: z.boolean().optional() }).optional(),
  /** Added to the item's price here, in percent. */
  markupPercent: z.number().min(-90).max(500).optional(),
  /** List items without being asked for each: those people add start out switched on here. */
  autoList: z.boolean().optional(),
  /** With autoList: also list items that are live on another account. Switching autoList off takes this back. */
  listFromOthers: z.boolean().optional(),
  postsPerDay: z.number().int().min(1).max(250).optional(),
  /** Browser marketplaces: mark a listing sold there when its item sells elsewhere. */
  takeDown: z.boolean().optional(),
  delistsPerDay: z.number().int().min(1).max(100).optional(),
  /** Browser marketplaces: open this many listings a day to copy their description and photos. 0: none. */
  detailsPerDay: z.number().int().min(0).max(300).optional(),
  /** Renew listings as soon as they are old enough, where the marketplace has that. */
  autoRenew: z.boolean().optional(),
  renewsPerDay: z.number().int().min(1).max(500).optional(),
  /** Hours, server time, to spread new listings over. From = to: around the clock. */
  postHours: HoursDto.optional(),
});

/** Workers check in about once a minute. One that missed a few is off. */
const WORKER_AWAY_MS = 3 * 60_000;

export const accountRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, registry, jobs } = s;
    app.addHook('preHandler', requireUser(db));

    type Details = Awaited<ReturnType<typeof s.details.progress>>;

    async function importProgress(a: Account, details: Details): Promise<ImportProgress | null> {
      const pacing = pacingOf(registry.get(a.marketplace), a);
      if (!pacing || (!a.last_import_at && !a.import_started_at)) return null;
      const now = new Date();
      const { left } = await db
        .selectFrom('job')
        .select((eb) => eb.fn.countAll<string>().as('left'))
        .where('type', '=', 'fetch_photo')
        .where('marketplace', '=', a.marketplace)
        .where('account_id', '=', a.id)
        .where('status', 'in', ['queued', 'running'])
        .executeTakeFirstOrThrow();
      const photosLeft = Number(left);
      const importing = !a.import_finished_at;
      // Opening listings starts after the first visit that imports.
      const detailsLeft = a.last_import_at && details?.perDay ? details.left : 0;
      if (!importing && !photosLeft && !detailsLeft) return null;
      const connected = a.status === 'connected';
      const progress: ImportProgress = {
        importing,
        unconfirmed: importing && a.import_unconfirmed !== null,
        canImport: false,
        running: false,
        scanned: a.import_scanned,
        listingsPerDay: pacing.listingsPerDay,
        nextAt: null,
        finishAt: null,
        photosLeft,
        photosDoneAt:
          photosLeft && connected ? new Date(now.getTime() + photosLeft * pacing.photoSeconds * 1000).toISOString() : null,
        detailsLeft,
        detailsRead: details?.read ?? 0,
        detailsDoneAt: detailsLeft && connected ? detailsDoneAt(detailsLeft, details!.perDay, details!.first, now).toISOString() : null,
        detailsRunning: details?.running ?? false,
      };
      if (!importing || !connected) return progress;
      const job = await db
        .selectFrom('job')
        .select(['status', 'run_after', 'payload', 'priority'])
        .where('account_id', '=', a.id)
        .where('type', '=', 'import_listings')
        .where('status', 'in', ['queued', 'running'])
        .executeTakeFirst();
      progress.running = job?.status === 'running';
      progress.canImport = !progress.running && !(await jobs.importWaitsUntil(a.id));
      const { tried } = await db
        .selectFrom('job')
        .select((eb) => eb.fn.max('created_at').as('tried'))
        .where('account_id', '=', a.id)
        .where('type', '=', 'import_listings')
        .executeTakeFirstOrThrow();
      // One that failed waits as long as one that worked.
      const later = Math.max(nextBatchAt(a, now)?.getTime() ?? 0, tried ? tried.getTime() + BATCH_RETRY_MS : 0, now.getTime());
      const due = job ? new Date(Math.max(job.run_after.getTime(), now.getTime())) : new Date(later);
      const next = progress.running ? now : job && job.priority >= ASKED_FOR ? due : afterQuiet(pacing.quietHours, due);
      const target = Number(job?.payload.maxListings ?? a.import_scanned + pacing.listingsPerDay);
      if (!progress.running) progress.nextAt = next.toISOString();
      progress.finishAt = finishDate(a, pacing.listingsPerDay, next, target)?.toISOString() ?? null;
      return progress;
    }
    const accountDto = async (a: Account) => {
      const details = await s.details.progress(a);
      const [progress, queue, canTakeDown, renew, workerOnline] = await Promise.all([
        importProgress(a, details),
        s.posting.queueOf(a),
        canChooseTakeDown(db, registry, a),
        s.renew.state(a),
        registry.get(a.marketplace)?.executor === 'worker'
          ? workerCan(db, a, 'check_sales', new Date(Date.now() - WORKER_AWAY_MS))
          : null,
      ]);
      const takeDown = canTakeDown
        ? { enabled: takeDownOn(a), perDay: pacingOf(registry.get(a.marketplace), a)?.delistsPerDay ?? 0, hides: registry.get(a.marketplace)?.takeDown === 'any' }
        : null;
      return toAccountDto(a, registry.get(a.marketplace), progress, queue, takeDown, details?.perDay ?? null, renew, workerOnline);
    };

    app.get(
      '/accounts',
      { schema: { operationId: 'listAccounts', tags: ['accounts'], response: { 200: z.array(AccountDto) } } },
      async () => Promise.all((await db.selectFrom('marketplace_account').selectAll().orderBy('created_at').execute()).map(accountDto)),
    );

    app.post(
      '/accounts',
      {
        schema: {
          operationId: 'createAccount',
          tags: ['accounts'],
          description:
            'Add an account on a browser-session marketplace (Facebook, ...). It starts as needs_auth; sign in over the WebSocket /api/accounts/{id}/sign-in, which shows the worker\'s browser. OAuth marketplaces use their connect endpoint instead.',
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
          .values({ marketplace: d.id, label: req.body.label, status: 'needs_auth' })
          .returningAll()
          .executeTakeFirstOrThrow();
        return toAccountDto(a, d);
      },
    );

    app.patch(
      '/accounts/:id',
      {
        schema: {
          operationId: 'updateAccount',
          tags: ['accounts'],
          description: 'Rename, pause or resume an account (resume after clearing a checkpoint), or change its settings.',
          params: IdParams,
          body: z.object({
            label: z.string().min(1).max(100).optional(),
            status: z.enum(['connected', 'paused']).optional(),
            settings: AccountSettings.optional(),
            /** From apps that still ask for it. Goes unused: the marketplace knows better. */
            listingEstimate: z.number().int().positive().max(1_000_000).nullable().optional(),
            /** The import wasn't sure that it read all listings. It did. */
            allListingsRead: z.boolean().optional(),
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
            ...(req.body.allListingsRead && current.import_unconfirmed !== null
              ? { import_finished_at: current.import_finished_at ?? new Date(), import_unconfirmed: null }
              : {}),
            ...(req.body.settings ? { settings: json({
                    ...current.settings,
                    ...req.body.settings,
                    // Switched on again later, it asks again.
                    ...(req.body.settings.autoList === false ? { listFromOthers: false } : {}),
                  }) } : {}),
            updated_at: new Date(),
          })
          .where('id', '=', req.params.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        if (req.body.status === 'connected') {
          await resolveAlerts(db, { kinds: ['auth_required', 'checkpoint'], accountId: a.id });
        } else if (req.body.status === 'paused') {
          // A visit that is under way stops within a minute, and picks up again on resume.
          await s.queue.releaseAccount(a.id);
        }
        if (req.body.settings) await s.posting.remindOfSetup(db, a);
        if (req.body.settings?.takeDown === false) await s.inventory.handBackTakeDowns(a);
        return accountDto(a);
      },
    );

    app.delete(
      '/accounts/:id',
      {
        schema: {
          operationId: 'deleteAccount',
          tags: ['accounts'],
          description: 'Disconnect an account. Its listings and jobs are removed; items and sales history stay.',
          params: IdParams,
          response: { 200: Ok },
        },
      },
      async (req) => {
        const covers = await db.selectFrom('listing').select('id').where('account_id', '=', req.params.id).where('cover_stored', '=', true).execute();
        const r = await db.deleteFrom('marketplace_account').where('id', '=', req.params.id).executeTakeFirst();
        if (!r.numDeletedRows) throw new NotFoundError('account');
        s.signIns.accountDeleted(req.params.id);
        await s.photos.removeCovers(covers.map((l) => l.id));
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
            operationId: type === 'import_listings' ? 'importNow' : 'checkSalesNow',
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
          const wait = type === 'import_listings' ? await jobs.importWaitsUntil(req.params.id) : null;
          if (wait) {
            throw new HttpError(409, "Today's part of the first import is done. The next one starts by itself tomorrow.");
          }
          const r = await jobs.enqueueForAccount(req.params.id, type, { priority: ASKED_FOR });
          if (!r) throw new HttpError(404, 'Account not found or marketplace cannot do this');
          return toJobDto(r.job);
        },
      );
    }

    app.get(
      '/accounts/:id/imports',
      { schema: { operationId: 'listImports', tags: ['accounts', 'import'], params: IdParams, response: { 200: z.array(ImportRunDto) } } },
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
