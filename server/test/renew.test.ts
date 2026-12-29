import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import type { Scheduler } from '../src/jobs/scheduler.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, seedFacebookAccount, testApp, testServices } from './helpers.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
let t: TestDb;
let s: Services;
let app: FastifyInstance;
let scheduler: Scheduler;
let accountId: string;

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  ({ app, scheduler } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + DAY) }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'import_run', 'job', 'listing', 'photo', 'item', 'marketplace_account', 'worker'] as const) await t.db.deleteFrom(table).execute();
  await worker(['renew_listings']);
  accountId = (await seedFacebookAccount(s)).id;
  await settings({ quietHours: null });
});

const worker = (jobTypes: string[]) =>
  t.db.insertInto('worker').values({ name: 'w', kind: 'browser', token_hash: hashToken('ovw_worker'), capabilities: JSON.stringify([{ marketplace: 'facebook', jobTypes }]) }).execute();
const request = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object, token = 'ovs_user') =>
  app.inject({ method, url: `/api${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object, token?: string) => {
  const res = await request(method, path, payload, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const settings = (values: object) => call('PATCH', `/accounts/${accountId}`, { settings: values });
const shown = async () => (await call('GET', '/accounts'))[0].renew;
const listing = (id: string) => t.db.selectFrom('listing').selectAll().where('external_id', '=', id).executeTakeFirstOrThrow();
const itemOf = async (id: string) => (await listing(id)).item_id!;
const imported = (ids: string[], renewal?: { inDays: number; left?: number }) =>
  t.db.transaction().execute((trx) =>
    s.importer.apply(
      trx,
      accountId,
      { listings: ids.map((id) => ({ externalId: id, status: 'active' as const, title: `Thing ${id}`, photoUrls: [], ...(renewal ? { renewal } : {}) })), complete: false, confirmed: true, reachedEnd: true },
      { source: 'worker' },
    ),
  );
const ids = (n: number) => Array.from({ length: n }, (_, i) => `L${String(i).padStart(2, '0')}`);
const renew = async (...externalIds: string[]) => call('POST', '/items/bulk/renew', { selection: { ids: await Promise.all(externalIds.map(itemOf)) } });
const summary = async (...externalIds: string[]) =>
  (await call('POST', '/items/bulk/summary', { selection: { ids: await Promise.all(externalIds.map(itemOf)) } })).accounts[0];
const visit = async () => {
  await scheduler.tick();
  const res = await request('POST', '/worker/jobs/claim', { capabilities: [{ marketplace: 'facebook', jobTypes: ['renew_listings'] }] }, 'ovw_worker');
  return res.statusCode === 200 ? res.json() : null;
};
const finish = (job: { id: string }, result: object) => call('POST', `/worker/jobs/${job.id}/complete`, { result }, 'ovw_worker');
/** Pretend that everything so far happened this long ago. */
const pass = async (hours: number) => {
  const ago = sql`${`${hours} hours`}::interval`;
  await sql`UPDATE job SET created_at = created_at - ${ago}`.execute(t.db);
  await sql`UPDATE listing SET first_seen_at = first_seen_at - ${ago}, renewed_at = renewed_at - ${ago}, renew_retry_at = renew_retry_at - ${ago}, renewable_at = renewable_at - ${ago}`.execute(t.db);
};
const daysFromNow = (d: Date | null) => Math.round((d!.getTime() - Date.now()) / DAY);

it('goes by what the marketplace says, or else by age', async () => {
  await imported(['old', 'often', 'soon'], { inDays: 0, left: 3 });
  await imported(['often'], { inDays: 0, left: 0 });
  await imported(['soon'], { inDays: 2 });
  await imported(['silent']);
  expect(await summary('old', 'often', 'soon', 'silent')).toMatchObject({ canRenew: true, toRenew: 1 });
  expect(daysFromNow(new Date((await summary('soon', 'silent')).renewNext))).toBe(2);
  await pass(7 * 24 + 1);
  expect((await summary('old', 'often', 'soon', 'silent')).toRenew).toBe(3);
  // Not what is sold, or on its way down.
  await t.db.updateTable('item').set({ status: 'sold' }).where('id', '=', await itemOf('old')).execute();
  await t.db.updateTable('listing').set({ delist_requested_at: new Date() }).where('external_id', '=', 'soon').execute();
  expect(await renew('old', 'often', 'soon', 'silent')).toEqual({ listings: 1 });
});

it('renews what someone asked for, a few at a time, and leaves the rest alone', async () => {
  await imported(ids(15), { inDays: 0, left: 5 });
  expect(await visit()).toBeNull();
  expect(await shown()).toEqual({ automatic: false, perDay: 50, waiting: 0 });
  expect(await renew(...ids(12))).toEqual({ listings: 12 });
  // Asking again changes nothing.
  expect(await renew(...ids(12))).toEqual({ listings: 12 });
  expect((await shown()).waiting).toBe(12);

  const job = await visit();
  expect(job.payload).toMatchObject({ others: [], max: 10 });
  expect(job.payload.wanted).toHaveLength(10);
  const [first, second, third] = job.payload.wanted;
  await call('POST', `/worker/jobs/${job.id}/progress`, { renewed: [{ externalId: first, renewal: { inDays: 6, left: 4 } }], refused: [second] }, 'ovw_worker');
  expect(await listing(first)).toMatchObject({ renew_requested_at: null, renewals_left: 4, renew_error: null, renewed_at: expect.any(Date) });
  expect(daysFromNow((await listing(first)).renewable_at)).toBe(6);
  expect(await listing(second)).toMatchObject({ renew_requested_at: null, renewed_at: null, renew_error: "Couldn't renew it on Facebook." });
  await finish(job, { renewed: [{ externalId: third }] });
  expect(daysFromNow((await listing(third)).renewable_at)).toBe(7);

  // The others are still in line, but not right away.
  expect((await shown()).waiting).toBe(9);
  expect(await visit()).toBeNull();
  await pass(0.2);
  expect((await visit()).payload.wanted).toHaveLength(9);
});

it('renews by itself only where that is on, evenly over the day and up to its limit', async () => {
  await imported(ids(40), { inDays: 0 });
  await settings({ autoRenew: true, renewsPerDay: 20 });
  const first = await visit();
  expect(first.payload).toMatchObject({ wanted: [], max: 10 });
  expect(first.payload.others).toHaveLength(40);
  await finish(first, { renewed: first.payload.others.slice(0, 10).map((externalId: string) => ({ externalId })) });
  await pass(1);
  expect(await visit()).toBeNull();
  // What someone asks for doesn't wait, and gets a visit of its own.
  await t.db.updateTable('listing').set({ listed_at: new Date() }).where('external_id', '=', 'L30').execute();
  await renew('L30');
  const asked = await visit();
  expect(asked.payload).toMatchObject({ wanted: ['L30'], others: [] });
  await finish(asked, { renewed: [{ externalId: 'L30' }] });
  await pass(12);
  const next = await visit();
  expect(next.payload.max).toBe(9);
  await finish(next, { renewed: next.payload.others.slice(0, 9).map((externalId: string) => ({ externalId })) });
  await pass(10);
  // 20 today.
  expect(await visit()).toBeNull();
  await pass(2);
  expect((await visit()).payload.max).toBe(10);
});

it('asks again tomorrow for what Facebook has no renewal for', async () => {
  await imported(ids(4), { inDays: 0 });
  await settings({ autoRenew: true });
  const job = await visit();
  await renew('L03');
  await call('POST', `/worker/jobs/${job.id}/progress`, { renewed: [{ externalId: 'L00' }], refused: [] }, 'ovw_worker');
  await finish(job, { refused: ['L03'], more: false });
  expect(daysFromNow((await listing('L00')).renewable_at)).toBe(7);
  expect(await listing('L01')).toMatchObject({ renew_error: null });
  expect(await listing('L03')).toMatchObject({ renew_error: "Couldn't renew it on Facebook.", renew_requested_at: null });
  // Whatever an import says.
  await imported(['L01', 'L02', 'L03'], { inDays: 0 });
  expect((await summary('L01')).toRenew).toBe(0);
  await pass(12);
  expect(await visit()).toBeNull();
  await pass(13);
  expect((await visit()).payload.others.sort()).toEqual(['L01', 'L02', 'L03']);
});

it('drops a visit nobody wants any more, and says when one went wrong', async () => {
  await imported(ids(3), { inDays: 0 });
  await settings({ autoRenew: true });
  await scheduler.tick();
  await settings({ autoRenew: false });
  expect(await visit()).toBeNull();
  expect(await call('GET', '/alerts')).toEqual([]);

  await settings({ autoRenew: true });
  await pass(5);
  const job = await visit();
  await call('POST', `/worker/jobs/${job.id}/fail`, { error: { code: 'error', message: "Facebook doesn't renew listings right now" } }, 'ovw_worker');
  expect(await call('GET', '/alerts')).toMatchObject([{ kind: 'renew_failed', message: expect.stringContaining('tries again tomorrow') }]);
  await pass(12);
  expect(await visit()).toBeNull();
  await pass(10);
  await finish(await visit(), { renewed: [{ externalId: 'L00' }] });
  expect(await call('GET', '/alerts')).toEqual([]);
});

it('offers nothing with a worker that is too old', async () => {
  await t.db.deleteFrom('worker').execute();
  await worker(['import_listings']);
  await imported(['A'], { inDays: 0 });
  await settings({ autoRenew: true });
  expect(await shown()).toBeNull();
  expect(await summary('A')).toMatchObject({ canRenew: false, toRenew: 0 });
  expect(await renew('A')).toEqual({ listings: 0 });
  await scheduler.tick();
  expect(await t.db.selectFrom('job').select('id').where('type', '=', 'renew_listings').execute()).toEqual([]);
});

it('has an answer from every marketplace', () => {
  for (const d of s.registry.list()) expect(d.renew !== null, d.id).toBe(d.jobTypes.includes('renew_listings'));
});

it('forgets a request that an import shows to be pointless', async () => {
  await imported(['A', 'B', 'C'], { inDays: 0, left: 1 });
  await renew('A', 'B', 'C');
  await imported(['A'], { inDays: 0, left: 0 });
  await imported(['B'], { inDays: 6 });
  expect(await listing('A')).toMatchObject({ renew_requested_at: null, renew_error: "It can't be renewed again." });
  expect(await listing('B')).toMatchObject({ renew_requested_at: null, renew_error: null });
  expect((await shown()).waiting).toBe(1);
});

it('renews one listing of an item and not the other', async () => {
  await imported(['A', 'B'], { inDays: 0 });
  const a = await listing('A');
  await t.db.updateTable('listing').set({ item_id: a.item_id }).where('external_id', '=', 'B').execute();
  expect(await call('POST', '/items/bulk/renew', { selection: { ids: [a.item_id] }, listingIds: [a.id] })).toEqual({ listings: 1 });
  expect((await listing('B')).renew_requested_at).toBeNull();
});

it('does in quiet hours only what someone asked for', async () => {
  await imported(['A', 'B'], { inDays: 0 });
  const hour = new Date().getHours();
  await settings({ autoRenew: true, quietHours: { from: hour, to: (hour + 2) % 24 } });
  expect(await visit()).toBeNull();
  await renew('A');
  expect((await visit()).payload).toMatchObject({ wanted: ['A'], others: [] });
});

it('counts only the newest 20 as ready, and the next ones once those are renewed', async () => {
  await imported(ids(24), { inDays: 0, left: 5 });
  // Dates for the first 22, L00 the newest. The other two are known only by their place in the list.
  await sql`UPDATE listing SET listed_at = now() - interval '30 days' - substr(external_id, 2)::int * interval '1 hour' WHERE external_id < 'L22'`.execute(t.db);
  await sql`UPDATE listing SET list_position = CASE external_id WHEN 'L22' THEN 2 ELSE 1 END WHERE external_id >= 'L22'`.execute(t.db);
  const ready = async () => {
    const items = (await call('GET', '/items?renewable=true&limit=50')).items as { id: string }[];
    const rows = await t.db.selectFrom('listing').select('external_id').where('item_id', 'in', items.map((i) => i.id)).orderBy('external_id').execute();
    return rows.map((r) => r.external_id);
  };
  expect(await ready()).toEqual(ids(20));
  expect((await call('GET', '/stats')).itemsToRenew).toBe(20);
  expect(await summary('L19', 'L20')).toMatchObject({ toRenew: 1 });
  expect(await summary('L20', 'L23')).toMatchObject({ toRenew: 0, renewNext: null });
  expect(await renew('L20')).toEqual({ listings: 0 });

  // What waits, or didn't work today, still takes a place at Facebook.
  expect(await renew('L00', 'L01')).toEqual({ listings: 2 });
  await sql`UPDATE listing SET renew_retry_at = now() + interval '1 day' WHERE external_id = 'L02'`.execute(t.db);
  expect(await ready()).toEqual(ids(20).slice(3));

  const state = async (...done: string[]) => sql`UPDATE listing SET renewable_at = now() + interval '7 days', renew_requested_at = null WHERE external_id = ANY(${done}::text[])`.execute(t.db);
  await state('L00', 'L01');
  expect(await ready()).toEqual(ids(22).slice(3));
  await state('L03');
  expect(await ready()).toEqual([...ids(22).slice(4), 'L23']);
});
