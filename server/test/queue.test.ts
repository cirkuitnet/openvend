import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { JobQueue, backoffSeconds } from '../src/jobs/queue.js';
import { type TestDb, createTestDb } from './helpers.js';

let t: TestDb;
let q: JobQueue;
let accountA: string;
let accountB: string;

beforeAll(async () => {
  t = await createTestDb();
  q = new JobQueue(t.db);
});
afterAll(() => t.drop());
beforeEach(async () => {
  await t.db.deleteFrom('job').execute();
  await t.db.deleteFrom('marketplace_account').execute();
  const a = await t.db
    .insertInto('marketplace_account')
    .values([
      { marketplace: 'facebook', label: 'A', status: 'connected' },
      { marketplace: 'facebook', label: 'B', status: 'connected' },
    ])
    .returning('id')
    .execute();
  accountA = a[0]!.id;
  accountB = a[1]!.id;
});

const fb = (accountId: string, extra: Partial<Parameters<JobQueue['enqueue']>[0]> = {}) => ({
  type: 'check_sales',
  executor: 'worker' as const,
  marketplace: 'facebook',
  accountId,
  payload: { accountId },
  ...extra,
});

describe('JobQueue', () => {
  it('deduplicates active jobs by key, but not finished ones', async () => {
    const one = await q.enqueue(fb(accountA, { dedupeKey: 'k' }));
    const two = await q.enqueue(fb(accountA, { dedupeKey: 'k' }));
    expect(one.created).toBe(true);
    expect(two.created).toBe(false);
    expect(two.job.id).toBe(one.job.id);

    const claimed = await q.claim({ executor: 'worker', owner: 'w1' });
    await q.complete(claimed!.id, 'w1', {});
    const three = await q.enqueue(fb(accountA, { dedupeKey: 'k' }));
    expect(three.created).toBe(true);
  });

  it('claims by priority, then age, and only due jobs', async () => {
    await q.enqueue(fb(accountA, { type: 'low' }));
    await q.enqueue(fb(accountB, { type: 'high', priority: 10 }));
    await q.enqueue(fb(accountB, { type: 'later', priority: 99, runAfter: new Date(Date.now() + 60_000) }));
    const first = await q.claim({ executor: 'worker', owner: 'w' });
    expect(first?.type).toBe('high');
    expect(first?.attempts).toBe(1);
    expect(first?.lease_owner).toBe('w');
  });

  it('filters worker claims by capability (marketplace + job type)', async () => {
    await q.enqueue(fb(accountA, { type: 'delist' }));
    expect(await q.claim({ executor: 'worker', owner: 'w', capabilities: [{ marketplace: 'facebook', jobTypes: ['check_sales'] }] })).toBeNull();
    expect(await q.claim({ executor: 'worker', owner: 'w', capabilities: [{ marketplace: 'poshmark', jobTypes: ['delist'] }] })).toBeNull();
    expect(await q.claim({ executor: 'worker', owner: 'w', capabilities: [{ marketplace: 'facebook', jobTypes: ['delist'] }] })).not.toBeNull();
  });

  it('runs one worker job per account at a time', async () => {
    await q.enqueue(fb(accountA, { type: 'one' }));
    await q.enqueue(fb(accountA, { type: 'two' }));
    await q.enqueue(fb(accountB, { type: 'three' }));
    const a = await q.claim({ executor: 'worker', owner: 'w1' });
    const b = await q.claim({ executor: 'worker', owner: 'w2' });
    const c = await q.claim({ executor: 'worker', owner: 'w3' });
    expect(a?.account_id).toBe(accountA);
    expect(b?.account_id).toBe(accountB);
    expect(c).toBeNull();
  });

  it('skips accounts that are not connected and accounts outside a worker scope', async () => {
    await q.enqueue(fb(accountA));
    await t.db.updateTable('marketplace_account').set({ status: 'paused' }).where('id', '=', accountA).execute();
    expect(await q.claim({ executor: 'worker', owner: 'w' })).toBeNull();
    await q.enqueue(fb(accountB));
    expect(await q.claim({ executor: 'worker', owner: 'w', accountIds: [accountA] })).toBeNull();
    expect((await q.claim({ executor: 'worker', owner: 'w', accountIds: [accountB] }))?.account_id).toBe(accountB);
  });

  it('never hands the same job to two concurrent claimers', async () => {
    for (let i = 0; i < 5; i++) await q.enqueue({ type: 't', executor: 'server', payload: {} });
    const claims = await Promise.all(Array.from({ length: 10 }, (_, i) => q.claim({ executor: 'server', owner: `s${i}` })));
    const ids = claims.filter(Boolean).map((j) => j!.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
  });

  it('retries retryable failures with backoff, then fails for good', async () => {
    const { job } = await q.enqueue({ type: 't', executor: 'server', payload: {}, maxAttempts: 2 });
    await q.claim({ executor: 'server', owner: 's' });
    const r1 = await q.fail(job.id, 's', { code: 'transient', message: 'boom' });
    expect(r1?.final).toBe(false);
    expect(r1?.job.status).toBe('queued');
    expect(r1!.job.run_after.getTime()).toBeGreaterThan(Date.now() + 20_000);

    await t.db.updateTable('job').set({ run_after: new Date() }).where('id', '=', job.id).execute();
    await q.claim({ executor: 'server', owner: 's' });
    const r2 = await q.fail(job.id, 's', { code: 'transient', message: 'boom again' });
    expect(r2?.final).toBe(true);
    expect(r2?.job.status).toBe('failed');
  });

  it('fails non-retryable errors immediately and ignores callers without the lease', async () => {
    const { job } = await q.enqueue({ type: 't', executor: 'server', payload: {} });
    await q.claim({ executor: 'server', owner: 's' });
    expect(await q.fail(job.id, 'someone-else', { code: 'error', message: 'x' })).toBeNull();
    expect(await q.complete(job.id, 'someone-else', {})).toBeNull();
    const r = await q.fail(job.id, 's', { code: 'not_found', message: 'gone' });
    expect(r?.final).toBe(true);
  });

  it('requeues jobs whose lease expired', async () => {
    const { job } = await q.enqueue({ type: 't', executor: 'server', payload: {} });
    await q.claim({ executor: 'server', owner: 's', leaseSeconds: 60 });
    await t.db.updateTable('job').set({ lease_expires_at: sql<Date>`now() - interval '1 second'` }).where('id', '=', job.id).execute();
    const reaped = await q.reapExpired();
    expect(reaped.map((j) => j.id)).toEqual([job.id]);
    expect(reaped[0]!.status).toBe('queued');
  });

  it('extends a lease on heartbeat', async () => {
    const { job } = await q.enqueue({ type: 't', executor: 'server', payload: {} });
    const claimed = await q.claim({ executor: 'server', owner: 's', leaseSeconds: 10 });
    const hb = await q.heartbeat(job.id, 's', 600);
    expect(hb!.lease_expires_at!.getTime()).toBeGreaterThan(claimed!.lease_expires_at!.getTime() + 500_000);
  });

  it('backs off exponentially, capped', () => {
    expect([1, 2, 3].map(backoffSeconds)).toEqual([30, 120, 480]);
    expect(backoffSeconds(20)).toBe(6 * 3600);
  });
});
