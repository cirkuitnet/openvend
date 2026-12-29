import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { up as fillCategoryNames } from '../src/db/migrations/0025_category_names.js';
import { up as fillSizes } from '../src/db/migrations/0028_sizes.js';
import { down as undoLargerPhotos, up as getLargerPhotos } from '../src/db/migrations/0029_larger_photos.js';
import { PhotoStore } from '../src/inventory/photos.js';
import { hashToken } from '../src/lib/crypto.js';
import { facebookSize } from '../src/marketplaces/facebook/details.js';
import { detailsDoneAt, detailsEveryMs, detailsToday } from '../src/jobs/pacing.js';
import type { Scheduler } from '../src/jobs/scheduler.js';
import { FetchMock, type TestDb, createTestDb, seedFacebookAccount, testApp, testServices } from './helpers.js';

const HOUR = 3600_000;
let t: TestDb;
let s: Services;
let app: FastifyInstance;
let scheduler: Scheduler;
let accountId: string;
const user = { authorization: 'Bearer ovs_user' };
const worker = { authorization: 'Bearer ovw_worker' };

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  ({ app, scheduler } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + HOUR * 1000) }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'import_run', 'job', 'listing', 'photo', 'item', 'marketplace_account', 'worker'] as const) await t.db.deleteFrom(table).execute();
  await t.db.insertInto('worker').values({ name: 'w', kind: 'browser', token_hash: hashToken('ovw_worker') }).execute();
  accountId = (await seedFacebookAccount(s)).id;
  await set({ settings: JSON.stringify({ quietHours: null }) });
});

const set = (values: object) => t.db.updateTable('marketplace_account').set(values).where('id', '=', accountId).execute();
const post = async (path: string, payload: object = {}, headers = worker) => {
  const res = await app.inject({ method: 'POST', url: `/api${path}`, headers, payload });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};
const claim = (...jobTypes: string[]) => post('/worker/jobs/claim', { capabilities: [{ marketplace: 'facebook', jobTypes }] });
const visit = async () => (await claim('read_details')).body;
const shown = async () => (await app.inject({ url: '/api/accounts', headers: user })).json()[0];
const photo = (name: string, signature = 1) => `https://photos.example/v/${name}.jpg?oh=${signature}`;
const details = (externalId: string, more: object = {}) => ({ externalId, description: `All about ${externalId}`, condition: 'Used - Good', photoUrls: [photo(externalId, 2), photo(`${externalId}-back`, 2)], ...more });
const listing = (externalId: string) => t.db.selectFrom('listing').selectAll().where('external_id', '=', externalId).executeTakeFirstOrThrow();
const itemOf = async (externalId: string) => {
  const { item_id } = await listing(externalId);
  const item = await t.db.selectFrom('item').selectAll().where('id', '=', item_id!).executeTakeFirstOrThrow();
  const photos = await t.db.selectFrom('photo').selectAll().where('item_id', '=', item_id!).orderBy('position').execute();
  return { ...item, photos: photos.map((p) => p.source_url) };
};
/** Import listings the way the list shows them: title and cover. */
const list = (ids: string[], finished = true) =>
  t.db.transaction().execute((trx) =>
    s.importer.apply(
      trx,
      accountId,
      { listings: ids.map((id) => ({ externalId: id, status: 'active' as const, title: `Thing ${id}`, photoUrls: [photo(id)] })), complete: false, reachedEnd: finished, confirmed: true },
      { source: 'worker' },
    ),
  );
const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `L${from + i}`);
/** Pretend that everything so far happened this long ago. */
const pass = async (hours: number) => {
  const ago = `${hours} hours`;
  const { sql } = await import('kysely');
  await sql`UPDATE job SET created_at = created_at - ${ago}::interval, updated_at = updated_at - ${ago}::interval`.execute(t.db);
  await sql`UPDATE listing SET details_tried_at = details_tried_at - ${ago}::interval`.execute(t.db);
};
const finish = (job: { id: string }, result: object) => post(`/worker/jobs/${job.id}/complete`, { result });

it('spreads visits over the day', () => {
  const p = { detailsPerDay: 100, detailsPerVisit: 10 };
  expect(detailsEveryMs({ ...p, quietHours: { from: 23, to: 7 } })).toBe(1.6 * HOUR);
  expect(detailsEveryMs({ ...p, quietHours: null })).toBe(2.4 * HOUR);
});

it('starts with 100 a day and works up to the limit', () => {
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * 24 * HOUR);
  expect([null, ago(0.5), ago(1), ago(2), ago(9)].map((first) => detailsToday(300, first, now))).toEqual([100, 100, 200, 300, 300]);
  expect(detailsToday(50, null, now)).toBe(50);
  const days = (left: number, perDay: number, first: Date | null) => (detailsDoneAt(left, perDay, first, now).getTime() - now.getTime()) / (24 * HOUR);
  // 100 + 200 + 9 × 300
  expect(days(3000, 300, null)).toBeCloseTo(11);
  expect(days(150, 300, null)).toBeCloseTo(1.25);
  expect(days(3000, 300, ago(5))).toBeCloseTo(10);
  expect(days(25, 50, null)).toBeCloseTo(0.5);
});

it('does nothing with a worker that is too old for it', async () => {
  await list(['A']);
  await claim('import_listings', 'check_sales');
  await scheduler.tick();
  expect(await t.db.selectFrom('job').select('id').where('type', '=', 'read_details').execute()).toEqual([]);
  expect(await shown()).toMatchObject({ detailsPerDay: null, importProgress: { detailsLeft: 0 } });
});

it('waits for the first visit to read the list, then opens a few at a time up to the day’s limit, and shows how far it is', async () => {
  await visit();
  await set({ settings: JSON.stringify({ quietHours: null, detailsPerDay: 25 }) });
  await scheduler.tick();
  expect(await visit()).toBeNull();
  // Not at the end of the list yet, but there is enough to begin with.
  await list(ids(0, 40), false);
  expect((await shown()).importProgress).toMatchObject({ importing: true, detailsLeft: 40 });
  const seen: string[] = [];
  const round = async () => {
    await scheduler.tick();
    const job = await visit();
    if (!job) return 0;
    seen.push(...job.payload.externalIds);
    await finish(job, { details: job.payload.externalIds.map((id: string) => details(id)) });
    return job.payload.externalIds.length;
  };
  expect(await round()).toBe(10);
  expect((await shown()).detailsPerDay).toBe(25);
  await list([]);
  const { importProgress } = await shown();
  expect(importProgress).toMatchObject({ importing: false, detailsLeft: 30, detailsRead: 10, detailsRunning: false });
  expect(Math.round((Date.parse(importProgress.detailsDoneAt) - Date.now()) / HOUR)).toBe(29);
  // Not again right away.
  expect(await round()).toBe(0);
  await pass(8);
  expect(await round()).toBe(10);
  await pass(8);
  // What a take-down opened today counts too.
  await t.db.insertInto('job').values({ type: 'delist', executor: 'worker', marketplace: 'facebook', account_id: accountId, status: 'succeeded', attempts: 1, payload: '{}' }).execute();
  expect(await round()).toBe(4);
  await pass(25);
  expect(await round()).toBe(10);
  await pass(25);
  expect(await round()).toBe(6);
  await pass(25);
  expect(await round()).toBe(0);
  expect(new Set(seen).size).toBe(40);
  expect(seen).toHaveLength(40);
});

it('starts at the top of the list, with what is new', async () => {
  await visit();
  const read = (names: string[]) =>
    t.db.transaction().execute((trx) =>
      s.importer.apply(
        trx,
        accountId,
        { listings: names.map((id, i) => ({ externalId: id, status: 'active' as const, title: `Thing ${id}`, photoUrls: [], position: i + 1 })), complete: false, reachedEnd: true, confirmed: true },
        { source: 'worker' },
      ),
    );
  await read(ids(0, 30));
  await read(['new', ...ids(0, 30)]);
  await scheduler.tick();
  expect((await visit()).payload.externalIds.slice(0, 4)).toEqual(['new', 'L0', 'L1', 'L2']);
  expect((await listing('new')).data).not.toHaveProperty('position');
});

it('opens those first that are wanted on another marketplace', async () => {
  await visit();
  await list(ids(0, 30));
  const other = await t.db.insertInto('marketplace_account').values({ marketplace: 'ebay', label: 'E', status: 'connected' }).returning('id').executeTakeFirstOrThrow();
  const { item_id } = await listing('L20');
  await t.db.insertInto('item_marketplace').values({ item_id: item_id!, account_id: other.id, enabled: true }).onConflict((c) => c.columns(['item_id', 'account_id']).doUpdateSet({ enabled: true })).execute();
  await scheduler.tick();
  expect((await visit()).payload.externalIds[0]).toBe('L20');
});

it('opening listings never holds back a take-down', async () => {
  await list(ids(0, 3));
  await set({ settings: JSON.stringify({ quietHours: null, detailsPerDay: 3, takeDown: true, delistsPerDay: 1 }) });
  await claim('read_details', 'delist');
  await scheduler.tick();
  const job = await visit();
  await finish(job, { details: ids(0, 3).map((id) => details(id)) });
  await claim('delist');
  await s.inventory.recordManualSale((await listing('L0')).item_id!, {});
  expect((await claim('delist')).status).toBe(200);
});

it("puts Facebook's category number into words", async () => {
  await visit();
  await list(['A', 'B', 'C', 'D']);
  await t.db.updateTable('item').set({ category: 'Mine' }).where('id', '=', (await listing('B')).item_id!).execute();
  await scheduler.tick();
  const toys = { categoryId: '606456512821491' };
  await finish(await visit(), { details: [details('A', toys), details('B', toys), details('C', { categoryId: '1' }), details('D', { ...toys, category: 'Lego' })] });
  const categories = async () => Object.fromEntries(await Promise.all(['A', 'B', 'C', 'D'].map(async (id) => [id, (await itemOf(id)).category])));
  expect(await categories()).toEqual({ A: 'Toys & Games', B: 'Mine', C: null, D: 'Lego' });

  // Listings read before the names were known.
  await t.db.updateTable('item').set({ category: null }).where('id', '=', (await listing('A')).item_id!).execute();
  const { category: _, ...data } = (await listing('A')).data;
  await t.db.updateTable('listing').set({ data: JSON.stringify(data) }).where('external_id', '=', 'A').execute();
  await fillCategoryNames(t.db as never);
  expect(await categories()).toEqual({ A: 'Toys & Games', B: 'Mine', C: null, D: 'Lego' });
  expect((await listing('A')).data).toMatchObject({ category: 'Toys & Games', extra: toys });
});

it('knows a size under the names Facebook gives it', async () => {
  expect(facebookSize({ Condition: 'New', 'Hat Style': 'Beanie', 'Sleeve Length': 'Long' })).toBeUndefined();
  expect(facebookSize({ "Women's Waist Size": '24', "Women's Regular Size": '4' })).toBe('4');
  expect(facebookSize({ "Women's Waist Size": '24' })).toBe('24');
  expect(facebookSize({ 'Hat Size': 'OSFM', Size: 'M' })).toBe('M');

  await visit();
  await list(['A', 'B', 'C']);
  const of = async (id: string) => (await listing(id)).item_id!;
  await t.db.updateTable('item').set({ size: 'Mine' }).where('id', '=', await of('B')).execute();
  await scheduler.tick();
  const large = { attributes: { Color: 'Red', "Men's Size": 'L' } };
  await finish(await visit(), { details: [details('A', large), details('B', large), details('C', { attributes: { Color: 'Red' } })] });
  const sizes = async () => [(await itemOf('A')).size, (await itemOf('B')).size, (await itemOf('C')).size];
  expect(await sizes()).toEqual(['L', 'Mine', null]);

  // Listings read before the names were known.
  await t.db.updateTable('item').set({ size: null }).where('id', '=', await of('A')).execute();
  for (const id of ['A', 'B']) {
    const { size: _, ...data } = (await listing(id)).data;
    await t.db.updateTable('listing').set({ data: JSON.stringify(data) }).where('external_id', '=', id).execute();
  }
  await fillSizes(t.db as never);
  expect(await sizes()).toEqual(['L', 'Mine', null]);
  expect((await listing('A')).data).toMatchObject({ size: 'L', extra: large });
});

it('fills in what is empty and leaves alone what someone wrote', async () => {
  await visit();
  await list(['A', 'B', 'C', 'D']);
  const b = (await listing('B')).item_id!;
  await app.inject({ method: 'PATCH', url: `/api/items/${b}`, headers: user, payload: { title: 'My title', description: 'My words' } });
  // Someone added a photo of their own to C.
  await t.db.insertInto('photo').values({ item_id: (await listing('C')).item_id!, position: 1, storage_key: 'mine.jpg', issues: [] }).execute();
  await scheduler.tick();
  const job = await visit();
  await finish(job, { details: [details('A', { canMarkSold: true, categoryId: '12', attributes: { Color: 'Red' } }), details('B'), details('C'), details('D', { photoUrls: [photo('other-size', 2), photo('D-back', 2)] })] });
  expect(await itemOf('A')).toMatchObject({ title: 'Thing A', description: 'All about A', condition: 'Used - Good', photos: [photo('A', 2), photo('A-back', 2)] });
  expect(await itemOf('B')).toMatchObject({ title: 'My title', description: 'My words', condition: 'Used - Good', photos: [photo('B', 2), photo('B-back', 2)] });
  expect((await itemOf('C')).photos).toEqual([photo('C', 2), null]);
  // The cover under another name isn't added twice.
  expect((await itemOf('D')).photos).toEqual([photo('D'), photo('D-back', 2)]);
  expect((await listing('A')).data).toMatchObject({ description: 'All about A', extra: { canMarkSold: true, categoryId: '12', attributes: { Color: 'Red' } } });

  // The next import knows less, and takes nothing away.
  await list(['A']);
  expect((await listing('A')).data).toMatchObject({ description: 'All about A', photoUrls: [photo('A', 2), photo('A-back', 2)] });
});

it('goes on where an interrupted visit stopped', async () => {
  await visit();
  await list(ids(0, 5));
  await scheduler.tick();
  const job = await visit();
  const [first, second] = job.payload.externalIds;
  expect((await post(`/worker/jobs/${job.id}/progress`, { details: [details(first)], unread: [second] })).status).toBe(200);
  await post(`/worker/jobs/${job.id}/fail`, { error: { code: 'checkpoint', message: 'Facebook asked to slow down.' } });
  expect((await shown()).status).toBe('paused');
  expect(await visit()).toBeNull();
  await app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}`, headers: user, payload: { status: 'connected' } });
  const again = await visit();
  expect(again.id).toBe(job.id);
  expect(again.payload.externalIds).toHaveLength(3);
  expect(again.payload.externalIds).not.toContain(first);
  expect(again.payload.externalIds).not.toContain(second);
});

it('tries a page it can’t read three times, a day apart, and says so', async () => {
  await visit();
  await list(['A']);
  for (let i = 0; i < 3; i++) {
    await scheduler.tick();
    const job = await visit();
    expect(job.payload.externalIds).toEqual(['A']);
    await post(`/worker/jobs/${job.id}/fail`, { error: { code: 'error', message: 'The page looks different.' } });
    await pass(3);
    await scheduler.tick();
    expect(await visit()).toBeNull();
    await pass(21);
  }
  await scheduler.tick();
  expect(await visit()).toBeNull();
  expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([{ kind: 'job_failed' }]);
});

it('opens a listing under review only once it has an item', async () => {
  await visit();
  await list(['A']);
  await t.db.updateTable('listing').set({ item_id: null, link_state: 'review' }).execute();
  await scheduler.tick();
  expect(await visit()).toBeNull();
  await post(`/listings/${(await listing('A')).id}/create-item`, {}, user);
  await scheduler.tick();
  expect((await visit()).payload.externalIds).toEqual(['A']);
});

it('can be switched off', async () => {
  await visit();
  await list(['A']);
  const res = await app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}`, headers: user, payload: { settings: { detailsPerDay: 0 } } });
  expect(res.json()).toMatchObject({ detailsPerDay: 0, importProgress: { detailsLeft: 0, photosLeft: 1 } });
  await scheduler.tick();
  expect(await visit()).toBeNull();
});

it('swaps the small cover from the list for the full one', async () => {
  const sized = (side: number, shade: string) => sharp({ create: { width: side, height: side, channels: 3, background: shade } }).jpeg().toBuffer();
  const small = (name: string) => `${photo(name)}&stp=c0.4.261.261a_dst-jpg_p261x260`;
  const importList = (names: string[]) =>
    t.db.transaction().execute((trx) =>
      s.importer.apply(
        trx,
        accountId,
        { listings: names.map((id) => ({ externalId: id, status: 'active' as const, title: `Thing ${id}`, photoUrls: [small(id)] })), complete: false, reachedEnd: true, confirmed: true },
        { source: 'worker' },
      ),
    );
  const files = new Map<string, Buffer>();
  const store = new PhotoStore(t.db, s.config.UPLOAD_DIR, (async (url: string) => {
    const body = files.get(url);
    return body ? new Response(new Uint8Array(body), { headers: { 'content-type': 'image/jpeg' } }) : new Response(null, { status: 403 });
  }) as typeof fetch);
  const photosOf = async (id: string) =>
    t.db.selectFrom('photo').selectAll().where('item_id', '=', (await listing(id)).item_id!).orderBy('position').execute();
  const queued = () => t.db.selectFrom('job').select(['payload', 'item_id']).where('type', '=', 'fetch_photo').where('status', '=', 'queued').execute();

  await importList(['A', 'B']);
  files.set(small('A'), await sized(261, '#111')).set(small('B'), await sized(261, '#222'));
  const [a] = await photosOf('A');
  const [b] = await photosOf('B');
  for (const p of [a!, b!]) await store.fetchRemote(p.id);
  await t.db.deleteFrom('job').where('type', '=', 'fetch_photo').execute();
  expect(await photosOf('A')).toMatchObject([{ long_side: 261 }]);

  await t.db.transaction().execute((trx) => s.details.apply(trx, accountId, { details: [details('A')], unread: [] }));
  const jobs = await queued();
  const swap = { photoId: a!.id, url: photo('A', 2) };
  expect(jobs.map((j) => j.payload)).toContainEqual(swap);
  // The address no longer works: the small one stays.
  await expect(store.fetchRemote(swap.photoId, swap.url)).rejects.toThrow('403');
  expect((await photosOf('A'))[0]).toMatchObject({ id: a!.id, storage_key: expect.any(String) });
  files.set(photo('A', 2), await sized(960, '#111'));
  expect(await store.fetchRemote(swap.photoId, swap.url)).toMatchObject({ bytes: expect.any(Number) });
  const after = await photosOf('A');
  expect(after).toHaveLength(2);
  expect(after[0]).toMatchObject({ position: 0, long_side: 960, source_url: photo('A', 2) });
  // Apps keep a photo they have seen, so it can't be under the same address.
  expect(after[0]!.id).not.toBe(a!.id);
  expect(await store.read(after[0]!.id)).toEqual(files.get(photo('A', 2)));
  await expect(readFile(store.path(a!.storage_key ?? `items/${a!.item_id}/${a!.id}.jpg`))).rejects.toThrow();

  // The next import has the small one again.
  await importList(['A', 'B']);
  expect((await listing('A')).data.photoUrls).toEqual(details('A').photoUrls);

  // B's page was read before OpenVend did any of this, and an import then forgot the larger address.
  await t.db.deleteFrom('job').execute();
  await t.db.updateTable('listing').set({ details_read_at: new Date(), details_tries: 1 }).where('external_id', '=', 'B').execute();
  await undoLargerPhotos(t.db as never);
  await getLargerPhotos(t.db as never);
  expect(await listing('B')).toMatchObject({ details_read_at: null, details_tries: 0 });
  expect(await queued()).toEqual([]);
  // With the address there is no need to open the page again.
  await t.db.updateTable('listing').set({ details_read_at: new Date(), data: JSON.stringify({ photoUrls: [photo('B', 2), photo('B-back', 2)] }) }).where('external_id', '=', 'B').execute();
  await undoLargerPhotos(t.db as never);
  await getLargerPhotos(t.db as never);
  expect(await queued()).toEqual([{ payload: { photoId: b!.id, url: photo('B', 2) }, item_id: b!.item_id }]);
  expect((await listing('B')).details_read_at).not.toBeNull();
  await store.checkStored();
  expect((await photosOf('B'))[0]!.long_side).toBe(261);
});
