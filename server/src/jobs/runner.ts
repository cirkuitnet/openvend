import { randomUUID } from 'node:crypto';
import { AdapterError, type JobError, JobPayloads, MarketplaceJobType } from '@openvend/contract';
import type { FastifyBaseLogger } from 'fastify';
import type { Database } from '../db/index.js';
import type { Job } from '../db/schema.js';
import type { PhotoStore } from '../inventory/photos.js';
import type { PushService } from '../push/service.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import { InvalidResultError, type JobService } from './service.js';

/** Server-internal job types, not part of the worker contract. */
export const INTERNAL_JOB_TYPES = ['fetch_photo', 'push'] as const;

export function toJobError(err: unknown): JobError {
  if (err instanceof AdapterError) return err.toJobError();
  if (err instanceof InvalidResultError) return { code: 'error', message: err.message, retryable: false };
  // fetch() network failures surface as TypeError('fetch failed').
  if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
    return { code: 'transient', message: err.message, retryable: true };
  }
  return { code: 'error', message: err instanceof Error ? err.message : String(err), retryable: true };
}

/**
 * Runs `executor = server` jobs in this process: API adapters (eBay) and internal work
 * (photo downloads, notifications). Polls the queue; several server instances can share one database.
 */
export class ServerJobRunner {
  private readonly owner = `server:${randomUUID()}`;
  private running = 0;
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;
  private readonly inflight = new Set<Promise<void>>();

  constructor(
    private readonly db: Database,
    private readonly jobs: JobService,
    private readonly registry: MarketplaceRegistry,
    private readonly photos: PhotoStore,
    private readonly push: PushService,
    private readonly log: FastifyBaseLogger,
    private readonly concurrency: number,
    private readonly pollMs = 2000,
  ) {}

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await Promise.allSettled([...this.inflight]);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    try {
      while (!this.stopped && this.running < this.concurrency) {
        const photosWaitFor: string[] = [];
        for (const d of this.registry.list()) {
          if (d.pacing && (await this.jobs.queue.photosTooSoon(d.id, d.pacing.photoSeconds))) photosWaitFor.push(d.id);
        }
        const job = await this.jobs.queue.claim({ executor: 'server', owner: this.owner, leaseSeconds: 600, photosWaitFor });
        if (!job) break;
        this.running++;
        const p = this.execute(job).finally(() => {
          this.running--;
          this.inflight.delete(p);
          this.schedule(0);
        });
        this.inflight.add(p);
      }
    } catch (err) {
      this.log.error({ err }, 'job claim failed');
    }
    this.schedule(this.pollMs);
  }

  /** Run one claimed job to completion. Exposed for tests. */
  async execute(job: Job): Promise<void> {
    const log = this.log.child({ jobId: job.id, type: job.type, marketplace: job.marketplace });
    const owner = job.lease_owner ?? this.owner;
    try {
      const result = await this.run(job);
      const done = await this.jobs.complete(job, owner, result, 'api');
      if (done) log.info('job succeeded');
      else log.warn('job finished after its lease was lost; result discarded');
    } catch (err) {
      const error = toJobError(err);
      log.warn({ err, code: error.code }, 'job failed');
      await this.jobs.fail(job, owner, error).catch((e: unknown) => log.error({ err: e }, 'recording job failure failed'));
    }
  }

  private async run(job: Job): Promise<unknown> {
    if (job.type === 'fetch_photo') {
      // Of an item, or the cover of a listing under review.
      const { photoId, url } = job.payload as { photoId?: string; url?: string };
      return photoId ? this.photos.fetchRemote(photoId, url) : this.photos.fetchCover(String(job.listing_id));
    }
    if (job.type === 'push') return this.push.run(job);
    const type = MarketplaceJobType.safeParse(job.type);
    if (!type.success) throw new AdapterError('unsupported', `Unknown job type ${job.type}`);
    if (!job.marketplace || !job.account_id) throw new AdapterError('error', 'Marketplace job without account');
    const adapter = this.registry.serverAdapter(job.marketplace);
    if (!adapter) throw new AdapterError('unsupported', `No server adapter for ${job.marketplace}`);
    const account = await this.db
      .selectFrom('marketplace_account')
      .selectAll()
      .where('id', '=', job.account_id)
      .executeTakeFirstOrThrow();
    const payload = await this.jobs.hydratePayload(job);
    const ctx = await adapter.context(account);
    switch (type.data) {
      case 'import_listings':
        if (!adapter.importListings) break;
        return adapter.importListings(ctx, JobPayloads.import_listings.parse(payload));
      case 'check_sales':
        if (!adapter.checkSales) break;
        return adapter.checkSales(ctx, JobPayloads.check_sales.parse(payload));
      case 'delist':
        if (!adapter.delist) break;
        return adapter.delist(ctx, JobPayloads.delist.parse(payload));
      case 'post_listing':
        if (!adapter.postListing) break;
        return adapter.postListing(ctx, JobPayloads.post_listing.parse(payload));
      case 'read_details':
        if (!adapter.readDetails) break;
        return adapter.readDetails(ctx, JobPayloads.read_details.parse(payload));
      case 'renew_listings':
        if (!adapter.renewListings) break;
        return adapter.renewListings(ctx, JobPayloads.renew_listings.parse(payload));
    }
    throw new AdapterError('unsupported', `${job.marketplace} does not support ${job.type}`);
  }
}
