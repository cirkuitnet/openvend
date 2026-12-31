import { type JobError, defaultRetryable } from '@openvend/contract';
import { sql } from 'kysely';
import { type Database, json } from '../db/index.js';
import type { Executor, Job } from '../db/schema.js';
import { ASKED_FOR, URGENT } from './pacing.js';

export interface EnqueueSpec {
  type: string;
  executor: Executor;
  payload: Record<string, unknown>;
  marketplace?: string | null;
  accountId?: string | null;
  itemId?: string | null;
  listingId?: string | null;
  priority?: number;
  maxAttempts?: number;
  runAfter?: Date;
  /** While a job with this key is queued or running, enqueueing another is a no-op. */
  dedupeKey?: string;
}

export interface ClaimFilter {
  executor: Executor;
  owner: string;
  leaseSeconds?: number;
  /** Only these marketplace/type pairs (worker capabilities). Omit for any. */
  capabilities?: { marketplace: string; jobTypes: readonly string[] }[];
  /** Only these job types (server runner). */
  types?: readonly string[];
  /** Only jobs of these accounts (worker scoped to accounts). */
  accountIds?: readonly string[] | null;
  /** The claiming worker: skips accounts whose login another worker holds. */
  workerId?: string;
  /** Accounts in their quiet hours: only jobs a person asked for, or that can't wait. */
  quietAccountIds?: readonly string[];
  /** Marketplaces where sales checks go on in the quiet hours. */
  salesChecksAtNight?: readonly string[];
  /** Marketplaces whose last photo download was too recent for another. */
  photosWaitFor?: readonly string[];
  /** Accounts that took enough listings down for now. */
  delistsWaitFor?: readonly string[];
}

/** What a browser says when a page doesn't do as told: "locator.click: Timeout 20000ms exceeded." */
export const BROWSER_WORDS = /^(locator|page|frame|elementHandle|browser|browserContext|keyboard|mouse)\.\w+: |Timeout \d+ ?ms exceeded/;
/** What a person reads in its place. */
export const PAGE_DIDNT_RESPOND = "The marketplace's page didn't respond the way it usually does. Try again later.";

/** A worker's error as a person may read it: never the browser's own words, which say nothing to them. */
export function readable<E extends { message: string }>(error: E): E {
  return BROWSER_WORDS.test(error.message) ? { ...error, message: PAGE_DIDNT_RESPOND } : error;
}

/** Why a take-down was dropped before a visit: the listing had sold or ended by itself. */
export const ALREADY_DOWN = 'No longer up';

/** Did an earlier try of this job fail after it may have changed something on the marketplace? */
export function mayHaveActed(job: Pick<Job, 'error'>): boolean {
  return (job.error as { acted?: boolean } | null)?.acted === true;
}

/**
 * Is a new listing perhaps up although the job didn't succeed? A worker says when it is about to
 * publish; from then on nobody but a person may try again.
 */
export function mayBeUp(job: Pick<Job, 'type' | 'executor' | 'error'>): boolean {
  return job.type === 'post_listing' && job.executor === 'worker' && mayHaveActed(job);
}

/** The same in SQL, for `job`. */
export const MAY_BE_UP = sql<boolean>`(type = 'post_listing' AND executor = 'worker' AND COALESCE((error->>'acted')::boolean, false))`;

/** Backoff for retryable failures: 30s, 2m, 8m, 32m, ... capped at 6h. */
export function backoffSeconds(attempt: number): number {
  return Math.min(30 * 4 ** Math.max(0, attempt - 1), 6 * 3600);
}

const toRow = (spec: EnqueueSpec) => ({
  type: spec.type,
  executor: spec.executor,
  payload: json(spec.payload),
  marketplace: spec.marketplace ?? null,
  account_id: spec.accountId ?? null,
  item_id: spec.itemId ?? null,
  listing_id: spec.listingId ?? null,
  priority: spec.priority ?? 0,
  max_attempts: spec.maxAttempts ?? 5,
  run_after: spec.runAfter ?? new Date(),
  dedupe_key: spec.dedupeKey ?? null,
});

/**
 * Postgres-backed job queue. Claims use `FOR UPDATE SKIP LOCKED`, so any number of server
 * runners and HTTP workers can pull from it concurrently. Leases expire, so a worker that
 * dies mid-job doesn't strand it.
 */
export class JobQueue {
  constructor(private readonly db: Database) {}

  /** Returns the new job, or the existing active one when the dedupe key is taken. */
  async enqueue(spec: EnqueueSpec, db: Database = this.db): Promise<{ job: Job; created: boolean }> {
    const inserted = await db
      .insertInto('job')
      .values(toRow(spec))
      .onConflict((oc) =>
        oc.column('dedupe_key').where('status', 'in', ['queued', 'running']).doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    if (inserted) return { job: inserted, created: true };
    const existing = await db
      .selectFrom('job')
      .selectAll()
      .where('dedupe_key', '=', spec.dedupeKey!)
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (existing) {
      // Someone asks for what was already waiting its turn.
      if (existing.status === 'queued' && (spec.priority ?? 0) > existing.priority) {
        await db.updateTable('job').set({ priority: spec.priority! }).where('id', '=', existing.id).execute();
      }
      return { job: existing, created: false };
    }
    // The other job finished between our insert and select; try once more.
    return this.enqueue(spec, db);
  }

  /** Many at once. One whose dedupe key is taken is left out. */
  async enqueueAll(specs: readonly EnqueueSpec[], db: Database = this.db): Promise<void> {
    // Postgres takes 65,535 values in one statement.
    for (let i = 0; i < specs.length; i += 1000) {
      await db
        .insertInto('job')
        .values(specs.slice(i, i + 1000).map(toRow))
        .onConflict((oc) => oc.column('dedupe_key').where('status', 'in', ['queued', 'running']).doNothing())
        .execute();
    }
  }

  /**
   * Atomically claim the next runnable job. Worker jobs additionally require that the
   * account is connected and has no other running worker job: one browser session per
   * account at a time.
   */
  async claim(filter: ClaimFilter): Promise<Job | null> {
    const lease = filter.leaseSeconds ?? 300;
    const caps = filter.capabilities ?? null;
    const capPairs = caps
      ? caps.flatMap((c) => c.jobTypes.map((t) => `${c.marketplace}:${t}`))
      : null;

    const result = await sql<Job>`
      UPDATE job SET
        status = 'running',
        attempts = attempts + 1,
        lease_owner = ${filter.owner},
        lease_expires_at = now() + make_interval(secs => ${lease}),
        started_at = COALESCE(started_at, now()),
        updated_at = now()
      WHERE id = (
        SELECT j.id FROM job j
        LEFT JOIN marketplace_account a ON a.id = j.account_id
        WHERE j.status = 'queued'
          AND j.executor = ${filter.executor}
          AND j.run_after <= now()
          AND (j.account_id IS NULL OR a.status = 'connected')
          ${capPairs ? sql`AND (j.marketplace || ':' || j.type) = ANY(${capPairs}::text[])` : sql``}
          ${filter.types ? sql`AND j.type = ANY(${[...filter.types]}::text[])` : sql``}
          ${filter.accountIds ? sql`AND j.account_id = ANY(${[...filter.accountIds]}::uuid[])` : sql``}
          ${filter.workerId ? sql`AND (a.worker_id IS NULL OR a.worker_id = ${filter.workerId})` : sql``}
          ${filter.quietAccountIds?.length ? sql`AND (j.priority >= ${ASKED_FOR} OR j.account_id <> ALL(${[...filter.quietAccountIds]}::uuid[])
            OR (j.type = 'check_sales' AND j.marketplace = ANY(${[...(filter.salesChecksAtNight ?? [])]}::text[])))` : sql``}
          ${filter.photosWaitFor?.length ? sql`AND NOT (j.type = 'fetch_photo' AND j.marketplace IS NOT NULL AND j.marketplace = ANY(${[...filter.photosWaitFor]}::text[]))` : sql``}
          ${filter.delistsWaitFor?.length ? sql`AND NOT (j.type = 'delist' AND j.account_id = ANY(${[...filter.delistsWaitFor]}::uuid[]))` : sql``}
          ${
            filter.executor === 'worker'
              ? sql`AND NOT EXISTS (
                  SELECT 1 FROM job r
                  WHERE r.status = 'running' AND r.account_id = j.account_id AND r.executor = 'worker'
                )`
              : sql``
          }
        ORDER BY j.priority DESC, j.run_after, j.created_at
        FOR UPDATE OF j SKIP LOCKED
        LIMIT 1
      )
      RETURNING *
    `.execute(this.db);
    return result.rows[0] ?? null;
  }

  async heartbeat(jobId: string, owner: string, extendSeconds: number): Promise<Job | null> {
    return (
      (await this.db
        .updateTable('job')
        .set({
          lease_expires_at: sql<Date>`now() + make_interval(secs => ${extendSeconds})`,
          updated_at: new Date(),
        })
        .where('id', '=', jobId)
        .where('status', '=', 'running')
        .where('lease_owner', '=', owner)
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  }

  /**
   * A worker is about to publish a listing. Says yes once per job: a second worker that took the job
   * over, or a second try, gets a no.
   */
  async publishing(jobId: string, owner: string, db: Database = this.db): Promise<boolean> {
    const r = await db
      .updateTable('job')
      // Kept if the worker is never heard from again.
      .set({ error: json({ code: 'error', message: 'Stopped while the listing was being published', acted: true }), updated_at: new Date() })
      .where('id', '=', jobId)
      .where('type', '=', 'post_listing')
      .where('status', '=', 'running')
      .where('lease_owner', '=', owner)
      .where(sql<boolean>`NOT ${MAY_BE_UP}`)
      .executeTakeFirst();
    return r.numUpdatedRows > 0n;
  }

  /** Mark succeeded. Returns null if the caller no longer holds the lease. */
  async complete(
    jobId: string,
    owner: string,
    result: Record<string, unknown>,
    db: Database = this.db,
  ): Promise<Job | null> {
    return (
      (await db
        .updateTable('job')
        .set({
          status: 'succeeded',
          result: json(result),
          error: null,
          lease_owner: null,
          lease_expires_at: null,
          finished_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', jobId)
        .where('status', '=', 'running')
        .where('lease_owner', '=', owner)
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  }

  /**
   * Record a failure. Retryable errors go back to the queue with backoff until max_attempts;
   * the rest fail permanently. `final` in the return says which happened.
   */
  async fail(
    jobId: string,
    owner: string,
    error: JobError,
    db: Database = this.db,
  ): Promise<{ job: Job; final: boolean } | null> {
    const current = await db
      .selectFrom('job')
      .selectAll()
      .where('id', '=', jobId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', owner)
      .forUpdate()
      .executeTakeFirst();
    if (!current) return null;
    const retryable = error.retryable ?? defaultRetryable(error.code);
    // Unless the marketplace itself said that nothing went up.
    const stored = error.notUp ? { ...error, acted: undefined } : mayHaveActed(current) ? { ...error, acted: true } : error;
    const final = !retryable || current.attempts >= current.max_attempts || mayBeUp({ ...current, error: stored });
    const delay = error.retryAfterSeconds ?? backoffSeconds(current.attempts);
    const job = await db
      .updateTable('job')
      .set({
        status: final ? 'failed' : 'queued',
        error: json(stored),
        lease_owner: null,
        lease_expires_at: null,
        run_after: final ? current.run_after : new Date(Date.now() + delay * 1000),
        finished_at: final ? new Date() : null,
        updated_at: new Date(),
      })
      .where('id', '=', jobId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return { job, final };
  }

  /** Requeue (or fail) running jobs whose lease ran out. Returns the affected jobs. */
  async reapExpired(): Promise<Job[]> {
    const final = sql`(attempts >= max_attempts OR ${MAY_BE_UP})`;
    const error = (acted: boolean) => json({ code: 'transient', message: 'Lease expired before the job finished', ...(acted ? { acted } : {}) });
    const result = await sql<Job>`
      UPDATE job SET
        status = CASE WHEN ${final} THEN 'failed'::job_status ELSE 'queued'::job_status END,
        finished_at = CASE WHEN ${final} THEN now() ELSE NULL END,
        -- A worker would have said that it was publishing. Anything else may have been under way.
        error = CASE WHEN type = 'post_listing' AND executor = 'worker' AND NOT ${MAY_BE_UP}
          THEN ${error(false)}::jsonb ELSE ${error(true)}::jsonb END,
        lease_owner = NULL,
        lease_expires_at = NULL,
        updated_at = now()
      WHERE status = 'running' AND lease_expires_at < now()
      RETURNING *
    `.execute(this.db);
    return result.rows;
  }

  /**
   * Take running worker jobs of an account back, to run once it is resumed. The worker notices at its
   * next call. One that is publishing a listing gets to finish, so that we learn what became of it.
   */
  async releaseAccount(accountId: string, db: Database = this.db): Promise<void> {
    await db
      .updateTable('job')
      .set({ status: 'queued', attempts: sql`greatest(attempts - 1, 0)`, lease_owner: null, lease_expires_at: null, updated_at: new Date() })
      .where('account_id', '=', accountId)
      .where('executor', '=', 'worker')
      .where('status', '=', 'running')
      .where(sql<boolean>`NOT ${MAY_BE_UP}`)
      .execute();
  }

  /** Is it too soon for another photo from this marketplace? An hour's break when it asked us to slow down. */
  async photosTooSoon(marketplace: string, everySeconds: number): Promise<boolean> {
    const recent = await sql`
      SELECT 1 FROM job
      WHERE type = 'fetch_photo' AND marketplace = ${marketplace} AND attempts > 0
        AND (updated_at > now() - make_interval(secs => ${everySeconds})
          OR (updated_at > now() - interval '1 hour' AND error->>'code' = 'rate_limited'))
      LIMIT 1
    `.execute(this.db);
    return recent.rows.length > 0;
  }

  /** Has this account taken enough listings down for the last 24 hours, or one just now? Tries count. */
  async delistsTooSoon(accountId: string, perDay: number, everyMinutes: number): Promise<boolean> {
    const { rows } = await sql<{ today: string; recent: string }>`
      SELECT count(*) AS today, count(*) FILTER (WHERE updated_at > now() - make_interval(mins => ${everyMinutes})) AS recent
      FROM job
      WHERE type = 'delist' AND account_id = ${accountId} AND attempts > 0 AND updated_at > now() - interval '24 hours'
        AND error->>'message' IS DISTINCT FROM ${ALREADY_DOWN}
    `.execute(this.db);
    return Number(rows[0]!.today) >= perDay || Number(rows[0]!.recent) > 0;
  }

  /**
   * Is a take-down that can't wait held up by the visit `runningJobId`? Only where ending that visit lets
   * this worker start it: not if it is paced out, or another visit is on its account.
   */
  async urgentTakeDownWaits(
    runningJobId: string,
    filter: { marketplaces: readonly string[]; workerId: string; accountIds: readonly string[] | null; delistsWaitFor: readonly string[] },
  ): Promise<boolean> {
    if (!filter.marketplaces.length) return false;
    const { rows } = await sql`
      SELECT 1 FROM job j
      JOIN marketplace_account a ON a.id = j.account_id
      WHERE j.status = 'queued' AND j.executor = 'worker' AND j.type = 'delist'
        AND j.priority >= ${URGENT} AND j.run_after <= now() AND a.status = 'connected'
        AND j.marketplace = ANY(${[...filter.marketplaces]}::text[])
        AND (a.worker_id IS NULL OR a.worker_id = ${filter.workerId})
        ${filter.accountIds ? sql`AND j.account_id = ANY(${[...filter.accountIds]}::uuid[])` : sql``}
        ${filter.delistsWaitFor.length ? sql`AND j.account_id <> ALL(${[...filter.delistsWaitFor]}::uuid[])` : sql``}
        AND NOT EXISTS (
          SELECT 1 FROM job r
          WHERE r.status = 'running' AND r.account_id = j.account_id AND r.executor = 'worker' AND r.id <> ${runningJobId}
        )
      LIMIT 1
    `.execute(this.db);
    return rows.length > 0;
  }

  /**
   * Take a running visit back without counting it as a try, to start again after `seconds`. The worker
   * learns of it as of a job that was called off. Not one that may have changed something. False: it stays.
   */
  async release(jobId: string, owner: string, seconds: number): Promise<boolean> {
    const done = await this.db
      .updateTable('job')
      .set({
        status: 'queued',
        attempts: sql`greatest(attempts - 1, 0)`,
        lease_owner: null,
        lease_expires_at: null,
        run_after: new Date(Date.now() + seconds * 1000),
        updated_at: new Date(),
      })
      .where('id', '=', jobId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', owner)
      .where(sql<boolean>`NOT ${MAY_BE_UP}`)
      .executeTakeFirst();
    return Number(done.numUpdatedRows) > 0;
  }

  /** Someone asks for what is still to be done: it goes before the scheduled work. Null: there is no such job. */
  async hurry(dedupeKey: string): Promise<Job | null> {
    return (
      (await this.db
        .updateTable('job')
        .set({ priority: sql<number>`greatest(priority, ${ASKED_FOR}::int)` })
        .where('dedupe_key', '=', dedupeKey)
        .where('status', 'in', ['queued', 'running'])
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  }

  async cancel(jobId: string): Promise<Job | null> {
    return (
      (await this.db
        .updateTable('job')
        .set({ status: 'cancelled', finished_at: new Date(), updated_at: new Date(), lease_owner: null })
        .where('id', '=', jobId)
        .where('status', 'in', ['queued', 'running'])
        // Too late: the listing is going up right now.
        .where(sql<boolean>`NOT ${MAY_BE_UP}`)
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  }

  /**
   * Put a failed or cancelled job back in the queue with a fresh attempt budget. A take-down remembers
   * that it may have worked, so that "sold" isn't taken for a buyer, and doesn't wait for the quiet hours to end.
   */
  async retry(jobId: string): Promise<Job | null> {
    return (
      (await this.db
        .updateTable('job')
        .set({
          status: 'queued',
          attempts: 0,
          run_after: new Date(),
          finished_at: null,
          error: sql`CASE WHEN type = 'delist' AND (error->>'acted')::boolean THEN ${json({ acted: true })}::jsonb END`,
          priority: sql<number>`CASE WHEN type = 'delist' THEN greatest(priority, ${ASKED_FOR}::int) ELSE priority END`,
          updated_at: new Date(),
        })
        .where('id', '=', jobId)
        .where('status', 'in', ['failed', 'cancelled'])
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  }
}
