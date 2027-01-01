import type { FastifyBaseLogger } from 'fastify';
import type { Database } from '../db/index.js';
import type { DetailsService } from '../inventory/details.js';
import type { InventoryService } from '../inventory/service.js';
import type { PostingService } from '../inventory/posting.js';
import type { RenewService } from '../inventory/renew.js';
import type { AnswerService } from '../inventory/answering.js';
import type { SecondLook } from '../inventory/second-look.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import { BATCH_RETRY_MS, nextBatchAt } from './pacing.js';
import type { JobService } from './service.js';

const DAY_MS = 24 * 3600_000;
const FORGET_AT_ONCE = 1000;

/**
 * Periodic work: sale checks, imports, listing details, renewals and new listings per connected account at its own
 * pace, lease reaping, and cleanup. Every enqueue is deduplicated, so running this in more
 * than one server process is harmless.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private forgottenAt = 0;

  constructor(
    private readonly db: Database,
    private readonly jobs: JobService,
    private readonly registry: MarketplaceRegistry,
    private readonly posting: PostingService,
    private readonly inventory: InventoryService,
    private readonly details: DetailsService,
    private readonly renew: RenewService,
    private readonly secondLook: SecondLook,
    private readonly answering: AnswerService,
    private readonly log: FastifyBaseLogger,
    private readonly intervalMs = 60_000,
  ) {}

  start(): void {
    const run = () => {
      void this.tick().catch((err: unknown) => this.log.error({ err }, 'scheduler tick failed'));
      // On its own: a model may take minutes, and nothing else should wait for it.
      void this.secondLook.run().catch((err: unknown) => this.log.error({ err }, 'comparing possible matches failed'));
      void this.answering.run().catch((err: unknown) => this.log.error({ err }, 'answering what marketplaces ask failed'));
    };
    run();
    this.timer = setInterval(run, this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.answering.stop();
  }

  async tick(now = new Date()): Promise<{ enqueued: number; reaped: number }> {
    const reaped = await this.jobs.reapExpired();
    let enqueued = 0;
    const accounts = await this.db
      .selectFrom('marketplace_account')
      .selectAll()
      .where('status', '=', 'connected')
      .execute();
    for (const a of accounts) {
      const d = this.registry.get(a.marketplace);
      if (!d) continue;
      const settings = a.settings as { salesPollMinutes?: number; importPollMinutes?: number };
      const salesEvery = (settings.salesPollMinutes ?? d.salesPollMinutes) * 60_000;
      const importEvery = (settings.importPollMinutes ?? d.importPollMinutes) * 60_000;

      // A failing account shouldn't be retried every tick: also wait out the interval since
      // the last attempt.
      const last = await this.lastJobs(a.id);
      const due = (lastDone: Date | null, lastTry: Date | undefined, every: number) =>
        (!lastDone || now.getTime() - lastDone.getTime() >= every) &&
        (!lastTry || now.getTime() - lastTry.getTime() >= every);

      if (salesEvery > 0 && d.jobTypes.includes('check_sales')) {
        if (due(a.sales_checked_until, last.check_sales, salesEvery)) {
          if ((await this.jobs.enqueueForAccount(a.id, 'check_sales'))?.created) enqueued++;
        }
      }
      if (d.executor === 'worker') await this.inventory.handBackTakeDowns(a);
      if (await this.posting.postNext(a, d, now)) enqueued++;
      if (await this.details.visitNext(a, now)) enqueued++;
      if (await this.renew.visitNext(a, now)) enqueued++;
      if (d.jobTypes.includes('import_listings')) {
        // A first import in daily batches keeps going, however rarely regular imports run.
        const batches = d.pacing && a.import_started_at && !a.import_finished_at;
        const every = batches ? BATCH_RETRY_MS : importEvery;
        if (batches && nextBatchAt(a, now)) continue;
        if (every > 0 && due(a.last_import_at, last.import_listings, every)) {
          if ((await this.jobs.enqueueForAccount(a.id, 'import_listings', { priority: -1 }))?.created) enqueued++;
        }
      }
    }
    await this.forgetSmallJobs(now);
    await this.db.deleteFrom('oauth_state').where('expires_at', '<', now).execute();
    await this.db.deleteFrom('session').where('expires_at', '<', now).execute();
    return { enqueued, reaped };
  }

  /** There is a job for every photo and notification, thousands of them. Once a day, those that are done and a week old go. */
  private async forgetSmallJobs(now: Date): Promise<void> {
    if (now.getTime() - this.forgottenAt < DAY_MS) return;
    const { numDeletedRows } = await this.db
      .deleteFrom('job')
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('job')
          .select('id')
          .where('type', 'in', ['fetch_photo', 'push'])
          // A notification that failed raised an alert.
          .where((w) => w.or([w('status', 'in', ['succeeded', 'cancelled']), w.and([w('status', '=', 'failed'), w('type', '=', 'push')])]))
          .where('updated_at', '<', new Date(now.getTime() - 7 * DAY_MS))
          .limit(FORGET_AT_ONCE),
      )
      .executeTakeFirstOrThrow();
    // More of them: the next tick goes on.
    if (numDeletedRows < FORGET_AT_ONCE) this.forgottenAt = now.getTime();
  }

  private async lastJobs(accountId: string): Promise<Record<string, Date | undefined>> {
    const rows = await this.db
      .selectFrom('job')
      .select(['type', (eb) => eb.fn.max('created_at').as('last')])
      .where('account_id', '=', accountId)
      .where('type', 'in', ['check_sales', 'import_listings'])
      .groupBy('type')
      .execute();
    return Object.fromEntries(rows.map((r) => [r.type, r.last as Date]));
  }
}
