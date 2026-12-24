import { type JobError, defaultRetryable } from '@openvend/contract';
import { sql } from 'kysely';
import { type Database, json } from '../db/index.js';
import type { Executor, Job } from '../db/schema.js';
import { ASKED_FOR } from './pacing.js';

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
  /** Accounts in their quiet hours: only jobs a person asked for. */
  quietAccountIds?: readonly string[];
  /** Marketplaces whose last photo download was too recent for another. */
  photosWaitFor?: readonly string[];
  /** Accounts that took enough listings down for now. */
  delistsWaitFor?: readonly string[];
}

/** Why a take-down was dropped before a visit: the listing had sold or ended by itself. */
export const ALREADY_DOWN = 'No longer up';

/** Did an earlier try of this job fail after it may have changed something on the marketplace? */
export function mayHaveActed(job: Pick<Job, 'error'>): boolean {
  return (job.error as { acted?: boolean } | null)?.acted === true;
}

/** Backoff for retryable failures: 30s, 2m, 8m, 32m, ... capped at 6h. */
export function backoffSeconds(attempt: number): number {
  return Math.min(30 * 4 ** Math.max(0, attempt - 1), 6 * 3600);
}

/**
 * Postgres-backed job queue. Claims use `FOR UPDATE SKIP LOCKED`, so any number of server
 * runners and HTTP workers can pull from it concurrently. Leases expire, so a worker that
 * dies mid-job doesn't strand it.
 */
export class JobQueue {
  constructor(private readonly db: Database) {}

  /** Returns the new job, or the existing active one when the dedupe key is taken. */
  async enqueue(spec: EnqueueSpec, db: Database = this.db): Promise<{ job: Job; created: boolean }> {
    const values = {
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
    };
    const inserted = await db
      .insertInto('job')
      .values(values)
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
          ${filter.quietAccountIds?.length ? sql`AND (j.priority >= ${ASKED_FOR} OR j.account_id <> ALL(${[...filter.quietAccountIds]}::uuid[]))` : sql``}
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
    const final = !retryable || current.attempts >= current.max_attempts;
    const delay = error.retryAfterSeconds ?? backoffSeconds(current.attempts);
    const job = await db
      .updateTable('job')
      .set({
        status: final ? 'failed' : 'queued',
        error: json(mayHaveActed(current) ? { ...error, acted: true } : error),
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
    const result = await sql<Job>`
      UPDATE job SET
        status = CASE WHEN attempts >= max_attempts THEN 'failed'::job_status ELSE 'queued'::job_status END,
        finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END,
        error = ${json({ code: 'transient', message: 'Lease expired before the job finished', acted: true })}::jsonb,
        lease_owner = NULL,
        lease_expires_at = NULL,
        updated_at = now()
      WHERE status = 'running' AND lease_expires_at < now()
      RETURNING *
    `.execute(this.db);
    return result.rows;
  }

  /** Take running worker jobs of an account back, to run once it is resumed. The worker notices at its next call. */
  async releaseAccount(accountId: string, db: Database = this.db): Promise<void> {
    await db
      .updateTable('job')
      .set({ status: 'queued', attempts: sql`greatest(attempts - 1, 0)`, lease_owner: null, lease_expires_at: null, updated_at: new Date() })
      .where('account_id', '=', accountId)
      .where('executor', '=', 'worker')
      .where('status', '=', 'running')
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

  async cancel(jobId: string): Promise<Job | null> {
    return (
      (await this.db
        .updateTable('job')
        .set({ status: 'cancelled', finished_at: new Date(), updated_at: new Date(), lease_owner: null })
        .where('id', '=', jobId)
        .where('status', 'in', ['queued', 'running'])
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  }

  /** Put a failed or cancelled job back in the queue with a fresh attempt budget. */
  async retry(jobId: string): Promise<Job | null> {
    return (
      (await this.db
        .updateTable('job')
        .set({
          status: 'queued',
          attempts: 0,
          run_after: new Date(),
          finished_at: null,
          error: null,
          updated_at: new Date(),
        })
        .where('id', '=', jobId)
        .where('status', 'in', ['failed', 'cancelled'])
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  }
}
