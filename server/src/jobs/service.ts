import {
  CheckSalesResult,
  AdapterError,
  DelistResult,
  ImportListingsResult,
  type JobError,
  type MarketplaceJobType,
  PostListingResult,
  ReadDetailsResult,
  RenewListingsResult,
  type RenewListingsPayload,
  type ProgressRequest,
  MarketplaceJobType as JobTypeSchema,
} from '@openvend/contract';
import { sql } from 'kysely';
import { z } from 'zod';
import { type Database, json } from '../db/index.js';
import type { ImportStats, Job } from '../db/schema.js';
import { raiseAlert } from '../inventory/alerts.js';
import { type DetailsService, NOTHING_TO_READ } from '../inventory/details.js';
import type { Importer } from '../inventory/importer.js';
import type { PostingService } from '../inventory/posting.js';
import { NOTHING_TO_RENEW, type RenewService } from '../inventory/renew.js';
import type { InventoryService } from '../inventory/service.js';
import { keepOffer } from '../marketplaces/offers.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import { ASKED_FOR, nextBatchAt, pacingOf } from './pacing.js';
import { ALREADY_DOWN, type JobQueue, mayBeUp, mayHaveActed } from './queue.js';

/** Re-read window for sale checks, so a sale reported slightly late isn't skipped. */
/** How long an import goes on looking for a listing that isn't for sale any more, counted back from the last one. */
const LOOK_FOR_MS = 3 * 24 * 3600_000;
const SALES_OVERLAP_MS = 15 * 60_000;
/** How far back the first sale check of a new account looks. */
const INITIAL_SALES_LOOKBACK_MS = 30 * 24 * 3600_000;

/** A post whose item sold, was switched off or got listed by hand before its turn. */
const NOT_WANTED = 'No longer waiting to be listed';

export class InvalidResultError extends Error {
  constructor(readonly issues: z.core.$ZodIssue[]) {
    super(`Invalid job result: ${issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    this.name = 'InvalidResultError';
  }
}

/**
 * What happens around a marketplace job, independent of who executes it: building the
 * payload at claim time, applying a result, and reacting to a failure.
 */
export class JobService {
  constructor(
    private readonly db: Database,
    readonly queue: JobQueue,
    private readonly registry: MarketplaceRegistry,
    private readonly inventory: InventoryService,
    private readonly importer: Importer,
    private readonly posting: PostingService,
    private readonly details: DetailsService,
    private readonly renew: RenewService,
  ) {}

  /**
   * Fill in the parts of a payload that must be fresh when the job runs (known listing ids,
   * the sales window), and persist them so the job record shows what the executor got.
   */
  async hydratePayload(job: Job): Promise<Record<string, unknown>> {
    if (!job.account_id) return job.payload;
    let payload = job.payload;
    const account = await this.db
      .selectFrom('marketplace_account')
      .selectAll()
      .where('id', '=', job.account_id)
      .executeTakeFirstOrThrow();
    const pacing = pacingOf(this.registry.get(account.marketplace), account);
    if (job.type === 'import_listings') {
      // The last attempt stopped halfway without saying so (a crash).
      await this.closePartialRun(this.db, job);
      const known = await this.db
        .selectFrom('listing')
        .select(['external_id', 'status', 'last_seen_at'])
        .where('account_id', '=', job.account_id)
        .execute();
      payload = { ...payload, accountId: job.account_id, knownExternalIds: known.map((k) => k.external_id), unsoldOnly: !!pacing };
      if (pacing && account.import_finished_at) {
        // One that was deleted never turns up: don't look for it among the sold ones forever.
        const since = (account.last_import_at?.getTime() ?? 0) - LOOK_FOR_MS;
        const up = known.filter((k) => (k.status === 'active' || k.status === 'unknown') && k.last_seen_at.getTime() > since);
        payload = { ...payload, activeExternalIds: up.map((k) => k.external_id) };
      }
      if (pacing && !account.import_finished_at) {
        if (pacing.listingsPerDay) {
          // A retry keeps its limit: it finishes today's batch rather than starting another.
          payload = { ...payload, maxListings: job.payload.maxListings ?? account.import_scanned + pacing.listingsPerDay };
        }
        if (!account.import_started_at) {
          await this.db.updateTable('marketplace_account').set({ import_started_at: new Date() }).where('id', '=', account.id).execute();
        }
      }
    } else if (job.type === 'check_sales') {
      const since = account.sales_checked_until
        ? new Date(account.sales_checked_until.getTime() - SALES_OVERLAP_MS)
        : new Date(Date.now() - INITIAL_SALES_LOOKBACK_MS);
      // One that is being reviewed or was unclear for another reason can sell as well.
      const active = await this.db
        .selectFrom('listing')
        .select('external_id')
        .where('account_id', '=', job.account_id)
        .where('status', 'in', ['active', 'unknown'])
        .execute();
      payload = {
        ...payload,
        accountId: job.account_id,
        since: since.toISOString(),
        activeExternalIds: active.map((a) => a.external_id),
        ...(pacing ? { maxListings: pacing.salesCheckListings } : {}),
      };
    } else if (job.type === 'post_listing') {
      const post = job.item_id ? await this.posting.payload(account, job.item_id) : null;
      if (!post) throw new AdapterError('not_found', NOT_WANTED);
      const prepared = this.registry.prepare(account.marketplace, post, post.details ?? {});
      const open = prepared && [...prepared.missing, ...prepared.toCheck.map((f) => `a look at the ${f.label.toLowerCase()}`)];
      if (open?.length) {
        const name = this.registry.get(account.marketplace)!.displayName;
        throw new AdapterError('unsupported', `${name} needs ${open.join(' and ')}. Add it to the item`);
      }
      payload = prepared ? { ...post, details: prepared.details } : post;
    } else if (job.type === 'read_details') {
      payload = await this.details.payload(account);
    } else if (job.type === 'renew_listings') {
      payload = await this.renew.payload(account);
    } else if (job.type === 'delist' && pacing) {
      const listing = await this.db.selectFrom('listing').select('status').where('id', '=', job.listing_id).executeTakeFirst();
      if (!listing || listing.status === 'ended' || listing.status === 'sold') throw new AdapterError('not_found', ALREADY_DOWN);
      payload = { ...payload, maxListings: pacing.salesCheckListings };
    } else {
      return payload;
    }
    await this.db.updateTable('job').set({ payload: json(payload) }).where('id', '=', job.id).execute();
    return payload;
  }

  /** Save part of a visit that is still running. Returns false if the caller lost its lease. */
  async progress(job: Job, owner: string, part: Exclude<ProgressRequest, { publishing: true }>): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const held = await trx
        .selectFrom('job')
        .selectAll()
        .where('id', '=', job.id)
        .where('type', '=', 'details' in part ? 'read_details' : 'renewed' in part ? 'renew_listings' : 'import_listings')
        .where('status', '=', 'running')
        .where('lease_owner', '=', owner)
        .forUpdate()
        .executeTakeFirst();
      if (!held?.account_id) return false;
      if ('details' in part) {
        await this.details.apply(trx, held.account_id, part);
        return true;
      }
      if ('renewed' in part) {
        await this.renew.apply(trx, { id: held.account_id, marketplace: held.marketplace! }, part);
        return true;
      }
      const stats = await this.importer.apply(
        trx,
        held.account_id,
        { ...part, complete: false, reachedEnd: false },
        { jobId: job.id, source: 'worker', partial: true, before: partialStats(held), expected: part.expected },
      );
      await trx.updateTable('job').set({ result: json({ stats }), updated_at: new Date() }).where('id', '=', job.id).execute();
      return true;
    });
  }

  /**
   * A worker filled in a new listing and is about to publish it. No, unless the item is still wanted
   * there and nobody was told yes for this job before.
   */
  async publishing(job: Job, owner: string): Promise<boolean> {
    if (job.type !== 'post_listing' || !job.account_id) return false;
    const account = await this.db.selectFrom('marketplace_account').selectAll().where('id', '=', job.account_id).executeTakeFirstOrThrow();
    if (!job.item_id || account.status !== 'connected' || !(await this.posting.payload(account, job.item_id))) {
      // Sold or switched off while the form was filled in.
      if (!mayBeUp(job)) await this.fail(job, owner, new AdapterError('not_found', NOT_WANTED).toJobError());
      return false;
    }
    return this.queue.publishing(job.id, owner);
  }

  /** Put what an interrupted visit did in the import history. */
  private async closePartialRun(db: Database, job: Job): Promise<void> {
    const stats = partialStats(job);
    if (job.type !== 'import_listings' || !job.account_id || !stats) return;
    await this.importer.recordRun(db, job.account_id, job.id, false, stats);
    await db.updateTable('job').set({ result: null }).where('id', '=', job.id).execute();
  }

  /** Validate and apply a result, then mark the job succeeded, all in one transaction. */
  async complete(job: Job, owner: string, rawResult: unknown, source: 'api' | 'worker'): Promise<Job | null> {
    const type = JobTypeSchema.safeParse(job.type);
    const done = await this.db.transaction().execute(async (trx) => {
      // Hold the job row first: a caller that lost its lease must not apply anything.
      const held = await trx
        .selectFrom('job')
        .select(['id', 'result'])
        .where('id', '=', job.id)
        .where('status', '=', 'running')
        .where('lease_owner', '=', owner)
        .forUpdate()
        .executeTakeFirst();
      if (!held) return null;
      let stored: Record<string, unknown> = (rawResult ?? {}) as Record<string, unknown>;
      if (type.success && job.account_id) {
        stored = await this.applyMarketplaceResult(trx, { ...job, result: held.result }, type.data, rawResult, source);
      }
      return this.queue.complete(job.id, owner, stored, trx);
    });
    if (done) await this.nextAsked(done);
    return done;
  }

  /** After a post: the next one someone wants up now. If this goes wrong, the scheduler does it within a minute. */
  private async nextAsked(job: Job): Promise<void> {
    if (job.type === 'post_listing' && job.account_id) await this.posting.postAsked(job.account_id).catch(() => {});
  }

  private async applyMarketplaceResult(
    trx: Database,
    job: Job,
    type: MarketplaceJobType,
    raw: unknown,
    source: 'api' | 'worker',
  ): Promise<Record<string, unknown>> {
    const accountId = job.account_id!;
    switch (type) {
      case 'import_listings': {
        const result = parse(ImportListingsResult, raw);
        // As it was sent, from the claim.
        const { payload } = await trx.selectFrom('job').select('payload').where('id', '=', job.id).executeTakeFirstOrThrow();
        const stats = await this.importer.apply(trx, accountId, result, {
          jobId: job.id,
          source,
          before: partialStats(job),
          unsoldOnly: (payload as { unsoldOnly?: boolean }).unsoldOnly,
        });
        // Keep the job row small: store the stats, not every listing.
        return { complete: result.complete, reachedEnd: result.reachedEnd, count: result.scanned ?? result.listings.length, stats };
      }
      case 'check_sales': {
        const result = parse(CheckSalesResult, raw);
        let applied = 0;
        for (const sale of result.sales) {
          const outcome = await this.inventory.recordSale(trx, accountId, sale, source);
          if (!outcome.duplicate) applied++;
        }
        for (const update of result.statusUpdates) {
          const listing = await trx
            .selectFrom('listing')
            .selectAll()
            .where('account_id', '=', accountId)
            .where('external_id', '=', update.externalId)
            .forUpdate()
            .executeTakeFirst();
          if (listing) await this.inventory.applyStatusUpdate(trx, listing, update.status, source);
        }
        const marked = Object.entries(result.pending ?? {});
        for (const pending of [true, false]) {
          const ids = marked.filter(([, is]) => is === pending).map(([id]) => id);
          if (!ids.length) continue;
          await trx
            .updateTable('listing')
            .set({ pending, updated_at: new Date() })
            .where('account_id', '=', accountId)
            .where('external_id', 'in', ids)
            .where('pending', '=', !pending)
            .execute();
        }
        await trx
          .updateTable('marketplace_account')
          .set({ sales_checked_until: result.checkedUntil, updated_at: new Date() })
          .where('id', '=', accountId)
          .execute();
        return {
          sales: result.sales.length,
          newSales: applied,
          statusUpdates: result.statusUpdates.length,
          checkedUntil: result.checkedUntil,
        };
      }
      case 'delist': {
        const result = parse(DelistResult, raw);
        if (job.listing_id) await this.inventory.applyDelistResult(trx, job.listing_id, result, job);
        return result;
      }
      case 'post_listing': {
        const result = parse(PostListingResult, raw);
        // The payload as it was sent, from the claim.
        const sent = await trx.selectFrom('job').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow();
        if (result.offers) await keepOffer(trx, this.registry, job.marketplace!, result.offers);
        await this.posting.posted(trx, sent, result);
        return result;
      }
      case 'read_details': {
        const result = parse(ReadDetailsResult, raw);
        await this.details.apply(trx, accountId, result);
        // The rest is with the listings.
        return {};
      }
      case 'renew_listings': {
        const result = parse(RenewListingsResult, raw);
        const { payload } = await trx.selectFrom('job').select('payload').where('id', '=', job.id).executeTakeFirstOrThrow();
        await this.renew.apply(trx, { id: accountId, marketplace: job.marketplace! }, result, payload as Partial<RenewListingsPayload>);
        return {};
      }
    }
  }

  /** Record a failure and react to what it means for the account. */
  async fail(job: Job, owner: string, error: JobError): Promise<Job | null> {
    const failed = await this.db.transaction().execute(async (trx) => {
      const failed = await this.queue.fail(job.id, owner, error, trx);
      if (!failed) return null;
      await this.closePartialRun(trx, failed.job);
      await this.onFailure(trx, failed.job, error, failed.final);
      return failed.job;
    });
    if (failed) await this.nextAsked(failed);
    return failed;
  }

  async onFailure(trx: Database, job: Job, error: JobError, final: boolean): Promise<void> {
    if (job.account_id && (error.code === 'auth_required' || error.code === 'checkpoint')) {
      const status = error.code === 'auth_required' ? 'needs_auth' : 'paused';
      const account = await trx
        .updateTable('marketplace_account')
        .set({ status, status_reason: error.message.slice(0, 500), updated_at: new Date() })
        .where('id', '=', job.account_id)
        .returning(['label'])
        .executeTakeFirst();
      // The job waits in the queue: once the account is reconnected it runs again.
      if (!mayBeUp(job)) {
        await trx
          .updateTable('job')
          .set({ status: 'queued', finished_at: null, attempts: 0, updated_at: new Date() })
          .where('id', '=', job.id)
          .execute();
      }
      await raiseAlert(trx, {
        kind: error.code,
        message:
          error.code === 'auth_required'
            ? `${account?.label ?? 'A marketplace account'} needs you to log in again.`
            : `${account?.label ?? 'A marketplace account'} hit a security check. OpenVend paused it; clear the check by hand, then resume the account.`,
        accountId: job.account_id,
        jobId: job.id,
      });
      if (!mayBeUp(job)) return;
    }
    if (job.type === 'post_listing' && error.code === 'rate_limited' && !mayBeUp(job)) {
      // Nobody needs to do anything, but nothing goes up for a while.
      await raiseAlert(trx, { kind: 'post_limit', message: `${error.message} OpenVend tries again later.`, accountId: job.account_id });
    }
    if (!final || error.message === NOTHING_TO_READ || error.message === NOTHING_TO_RENEW) return;
    if (job.type === 'read_details') await this.details.failed(trx, job);
    if (job.type === 'renew_listings') return this.renew.failed(trx, job, error.message);
    if (job.type === 'delist') {
      if (error.message === ALREADY_DOWN) return;
      await raiseAlert(trx, {
        kind: 'delist_failed',
        message: `Couldn't take a listing down on ${(job.marketplace && this.registry.get(job.marketplace)?.displayName) ?? job.marketplace}: ${error.message.replace(/\.$/, '')}. ${mayHaveActed(job) ? 'It may still be up: check, and' : 'It is still up;'} take it down there yourself.`,
        accountId: job.account_id,
        itemId: job.item_id,
        listingId: job.listing_id,
        jobId: job.id,
      });
    } else if (job.type === 'post_listing') {
      // Not the item's fault: it keeps its place in line.
      if (!mayBeUp(job) && (error.code === 'rate_limited' || error.message === NOT_WANTED)) return;
      if (error.offers && job.marketplace && job.account_id && job.item_id) {
        await keepOffer(trx, this.registry, job.marketplace, error.offers);
        // Now it is a question like any other, with the choices to pick from.
        if (!mayBeUp(job) && (await this.posting.asksAbout(job.item_id, job.account_id))) return;
      }
      // It shows up under "To fix" (inventory/to-fix.ts).
      await this.posting.failed(trx, job, error.message);
    } else if (job.type === 'push') {
      await raiseAlert(trx, {
        kind: 'push_failed',
        message: `OpenVend couldn't send a notification to a phone. ${error.message.replace(/\.?$/, '.')}`,
      });
    } else if (job.type !== 'fetch_photo') {
      await raiseAlert(trx, {
        kind: 'job_failed',
        message: this.whatFailed(job, error.message),
        accountId: job.account_id,
        jobId: job.id,
      });
    }
  }

  private whatFailed(job: Job, reason: string): string {
    const name = (job.marketplace && this.registry.get(job.marketplace)?.displayName) ?? 'the server';
    const why = reason.replace(/\.?$/, '.');
    if (job.type === 'import_listings') return `The import from ${name} stopped. ${why} What it read so far is kept. You can start it again under Marketplaces.`;
    if (job.type === 'check_sales') return `OpenVend couldn't check ${name} for sales. ${why} It tries again by itself.`;
    if (job.type === 'read_details') return `OpenVend couldn't copy the details of listings from ${name}. ${why} It tries again by itself.`;
    return `${job.type} on ${name} failed: ${why}`;
  }

  /** Lease expiry: requeue, and alert on jobs that ran out of attempts. */
  async reapExpired(): Promise<number> {
    const reaped = await this.queue.reapExpired();
    for (const job of reaped) {
      if (job.status === 'failed') {
        await this.onFailure(this.db, job, job.error as unknown as JobError, true);
      }
    }
    return reaped.length;
  }

  /**
   * When someone may ask for an import again. Null: any time. The first import of a paced
   * marketplace does one batch a day, whoever asks.
   */
  async importWaitsUntil(accountId: string): Promise<Date | null> {
    const account = await this.db.selectFrom('marketplace_account').selectAll().where('id', '=', accountId).executeTakeFirst();
    // Reading it again is how to be sure.
    if (!account || account.import_unconfirmed !== null) return null;
    return this.registry.get(account.marketplace)?.pacing ? nextBatchAt(account) : null;
  }

  /** Queue a marketplace job for an account, routed to the right executor. */
  async enqueueForAccount(
    accountId: string,
    type: 'import_listings' | 'check_sales',
    opts: { priority?: number } = {},
  ): Promise<{ job: Job; created: boolean } | null> {
    const account = await this.db
      .selectFrom('marketplace_account')
      .select(['id', 'marketplace'])
      .where('id', '=', accountId)
      .executeTakeFirst();
    if (!account) return null;
    const descriptor = this.registry.get(account.marketplace);
    if (!descriptor || !this.registry.supports(account.marketplace, type)) return null;
    const queued = await this.queue.enqueue({
      type,
      executor: descriptor.executor,
      marketplace: account.marketplace,
      accountId,
      payload: { accountId },
      priority: opts.priority ?? 0,
      dedupeKey: `${type === 'import_listings' ? 'import' : 'sales'}:${accountId}`,
    });
    // Someone wants it now: don't sit out the pause after a failure, unless the marketplace asked for that.
    if ((opts.priority ?? 0) >= ASKED_FOR && !queued.created) {
      await this.db
        .updateTable('job')
        .set({ run_after: new Date() })
        .where('id', '=', queued.job.id)
        .where('status', '=', 'queued')
        .where('run_after', '>', new Date())
        .where((eb) => eb.or([eb('error', 'is', null), sql<boolean>`error->>'code' <> 'rate_limited'`]))
        .execute();
    }
    return queued;
  }
}

/** What the parts of a running import have done so far. */
function partialStats(job: Pick<Job, 'result'>): ImportStats | undefined {
  return job.result?.stats as ImportStats | undefined;
}

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.infer<S> {
  const r = schema.safeParse(raw);
  if (!r.success) throw new InvalidResultError(r.error.issues);
  return r.data;
}
