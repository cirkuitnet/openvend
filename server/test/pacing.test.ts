import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Services } from '../src/app.js';
import { hashToken } from '../src/lib/crypto.js';
import { afterQuiet, isQuiet } from '../src/jobs/pacing.js';
import type { ServerJobRunner } from '../src/jobs/runner.js';
import type { Scheduler } from '../src/jobs/scheduler.js';
import { facebookDescriptor } from '../src/marketplaces/facebook/descriptor.js';
import { FetchMock, type TestDb, createTestDb, seedFacebookAccount, testApp, testServices } from './helpers.js';

const HOUR = 3600_000;
const night = { from: 23, to: 7 };
let t: TestDb;
let s: Services;
let f: FetchMock;
let app: FastifyInstance;
let runner: ServerJobRunner;
let scheduler: Scheduler;
let accountId: string;
const user = { authorization: 'Bearer ovs_user' };
const worker = { authorization: 'Bearer ovw_worker' };

beforeAll(async () => {
  t = await createTestDb();
  f = new FetchMock();
  s = await testServices(t.db, f.fetch);
  ({ app, runner, scheduler } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + HOUR * 1000) }).execute();
  await t.db.insertInto('worker').values({ name: 'w', kind: 'browser', token_hash: hashToken('ovw_worker') }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'import_run', 'job', 'listing', 'photo', 'item', 'marketplace_account'] as const) await t.db.deleteFrom(table).execute();
  accountId = (await seedFacebookAccount(s)).id;
  await set({ settings: JSON.stringify({ quietHours: null }) });
});
afterEach(() => vi.useRealTimers());

const set = (values: object) => t.db.updateTable('marketplace_account').set(values).where('id', '=', accountId).execute();
const account = () => t.db.selectFrom('marketplace_account').selectAll().where('id', '=', accountId).executeTakeFirstOrThrow();
const listings = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => ({ externalId: `L${from + i}`, status: 'active', title: `Nike shirt size M, number ${from + i}`, photoUrls: [`https://photos.example/${from + i}.jpg`] }));
const post = async (path: string, payload: object = {}, headers = worker) => {
  const res = await app.inject({ method: 'POST', url: `/api${path}`, headers, payload });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};
const claim = (type = 'import_listings') => post('/worker/jobs/claim', { capabilities: [{ marketplace: 'facebook', jobTypes: [type] }] });
const shown = async () => (await app.inject({ url: '/api/accounts', headers: user })).json()[0];

describe('quiet hours', () => {
  it('span midnight', () => {
    const at = (h: number, m = 0) => new Date(2026, 11, 24, h, m);
    expect([22, 23, 0, 6, 7, 12].map((h) => isQuiet(night, at(h)))).toEqual([false, true, true, true, false, false]);
    expect(isQuiet({ from: 1, to: 5 }, at(3))).toBe(true);
    expect(isQuiet({ from: 1, to: 5 }, at(5))).toBe(false);
    expect(isQuiet(null, at(3))).toBe(false);
    expect(afterQuiet(night, at(23, 30))).toEqual(new Date(2026, 11, 25, 7));
    expect(afterQuiet(night, at(2))).toEqual(at(7));
    expect(afterQuiet(night, at(8))).toEqual(at(8));
  });

  it('hold back scheduled work, but not what a person asks for', async () => {
    const h = new Date().getHours();
    await set({ settings: JSON.stringify({ quietHours: { from: h, to: (h + 2) % 24 } }) });
    await scheduler.tick();
    expect((await claim()).status).toBe(204);
    expect((await claim('check_sales')).status).toBe(204);
    // The waiting job is moved up rather than doubled.
    expect((await post(`/accounts/${accountId}/import`, {}, user)).status).toBe(200);
    expect((await claim()).status).toBe(200);
  });
});

describe('taking listings down', () => {
  const caps = (...jobTypes: string[]) => post('/worker/jobs/claim', { capabilities: [{ marketplace: 'facebook', jobTypes }] });
  /** Sell `n` items that are up on Facebook. */
  async function sell(n: number) {
    for (let i = 0; i < n; i++) {
      const item = await t.db.insertInto('item').values({ title: `Shirt ${i}` }).returning('id').executeTakeFirstOrThrow();
      await t.db.insertInto('listing').values({ account_id: accountId, marketplace: 'facebook', item_id: item.id, link_state: 'linked', external_id: `S${i}`, status: 'active', title: `Shirt ${i}`, quantity: 1 }).execute();
      await s.inventory.recordManualSale(item.id, {});
    }
  }
  const later = (minutes: number) => t.db.updateTable('job').set({ updated_at: new Date(Date.now() - minutes * 60_000) }).where('attempts', '>', 0).execute();
  const down = async () => {
    const r = await caps('delist');
    if (r.status === 200) await post(`/worker/jobs/${r.body.id}/complete`, { result: { outcome: 'ended' } });
    return r.status;
  };

  it('is offered only once the worker can do it, and is on until switched off', async () => {
    await caps('check_sales');
    expect((await shown()).takeDown).toBeNull();
    await caps('check_sales', 'delist');
    expect((await shown()).takeDown).toEqual({ enabled: true, perDay: 20, hides: false });
    const patch = (settings: object) => app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}`, headers: user, payload: { settings } });
    expect((await patch({ takeDown: false })).json().takeDown).toEqual({ enabled: false, perDay: 20, hides: false });
    await sell(1);
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'delist').execute()).toEqual([]);
    expect((await patch({ takeDown: true, delistsPerDay: 5 })).json().takeDown).toEqual({ enabled: true, perDay: 5, hides: false });
    expect((await patch({ delistsPerDay: 0 })).statusCode).toBe(400);

    // Switching it off hands what still waits to a person.
    for (const table of ['listing', 'item'] as const) await t.db.deleteFrom(table).execute();
    await t.db.deleteFrom('alert').execute();
    await sell(1);
    expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([]);
    await patch({ takeDown: false });
    expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([{ kind: 'manual_delist' }]);
    expect((await caps('delist')).status).toBe(204);
  });

  it('goes one at a time, some minutes apart, and stops at the day’s limit', async () => {
    await caps('delist');
    await set({ settings: JSON.stringify({ quietHours: null, takeDown: true, delistsPerDay: 2 }) });
    await sell(3);
    expect(await down()).toBe(200);
    expect(await down()).toBe(204);
    await later(11);
    expect(await down()).toBe(200);
    await later(11);
    expect(await down()).toBe(204);
    await later(25 * 60);
    expect(await down()).toBe(200);
  });

  it('does not wait for the quiet hours to end', async () => {
    await caps('delist');
    const h = new Date().getHours();
    await set({ settings: JSON.stringify({ quietHours: { from: h, to: (h + 2) % 24 }, takeDown: true }) });
    await sell(2);
    expect(await down()).toBe(200);
    // Still one at a time, some minutes apart.
    expect(await down()).toBe(204);
  });

  it('drops one that came down before its turn, and says where to look when one failed', async () => {
    await caps('delist');
    await set({ settings: JSON.stringify({ quietHours: null, takeDown: true }) });
    await sell(2);
    await t.db.updateTable('listing').set({ status: 'ended' }).where('external_id', '=', 'S0').execute();
    const job = (await caps('delist')).body;
    expect(job.payload).toMatchObject({ externalId: 'S1', maxListings: 300 });
    await post(`/worker/jobs/${job.id}/fail`, { error: { code: 'error', message: 'Lost the page.', acted: true } });
    const alerts = await t.db.selectFrom('alert').select(['kind', 'message']).execute();
    expect(alerts).toEqual([{ kind: 'delist_failed', message: expect.stringContaining('Lost the page. It may still be up') }]);
  });
});

describe('the first import', () => {
  it('reads everything in one visit, and takes in only what is for sale', async () => {
    await scheduler.tick();
    const job = (await claim()).body;
    expect(job.payload.maxListings).toBeUndefined();
    expect((await shown()).importProgress).toMatchObject({ importing: true, running: true, listingsPerDay: 0, finishAt: null });
    const [up, ...others] = listings(0, 4);
    const gone = others.map((l, i) => ({ ...l, status: ['sold', 'ended', 'unknown'][i] }));
    await post(`/worker/jobs/${job.id}/complete`, { result: { listings: [up, ...gone], scanned: 4, reachedEnd: true, complete: false, confirmed: true } });
    expect(await t.db.selectFrom('listing').select('external_id').execute()).toEqual([{ external_id: 'L0' }]);
    expect(await t.db.selectFrom('item').select('id').execute()).toHaveLength(1);
    expect(await t.db.selectFrom('sale_event').select('id').where('account_id', '=', accountId).execute()).toEqual([]);
    expect((await account()).import_finished_at).not.toBeNull();
  });

  it('can go a batch further each day, shows when it will be done, and then reads everything', async () => {
    await set({ settings: JSON.stringify({ quietHours: null, listingsPerDay: 500 }) });
    await scheduler.tick();
    const job = (await claim()).body;
    expect(job.payload.maxListings).toBe(500);

    // Saved on the way: items exist before the visit is over.
    expect((await post(`/worker/jobs/${job.id}/progress`, { listings: listings(0, 100), scanned: 120, expected: 1200 })).status).toBe(200);
    expect(await t.db.selectFrom('item').select('id').execute()).toHaveLength(100);
    const progress = (await shown()).importProgress;
    expect(progress).toMatchObject({ importing: true, running: true, scanned: 120, listingsPerDay: 500, nextAt: null, photosLeft: 100 });
    // This batch reads to 500, two more to go.
    expect(Math.round((Date.parse(progress.finishAt) - Date.now()) / HOUR)).toBe(48);

    expect((await post(`/worker/jobs/${job.id}/complete`, { result: { listings: listings(100, 101), scanned: 505, reachedEnd: false, complete: false } })).status).toBe(200);
    const runs = await t.db.selectFrom('import_run').selectAll().execute();
    expect(runs).toMatchObject([{ complete: false, stats: { seen: 505, createdItems: 101 } }]);

    // Nobody gets a second batch today.
    expect(await post(`/accounts/${accountId}/import`, {}, user)).toMatchObject({ status: 409, body: { message: expect.stringContaining('tomorrow') } });
    await t.db.deleteFrom('job').where('type', '=', 'check_sales').execute();
    await scheduler.tick(new Date(Date.now() + 10 * HOUR));
    expect((await claim()).status).toBe(204);

    // Tomorrow, even if regular imports are off.
    await set({ last_import_at: new Date(Date.now() - 21 * HOUR), settings: JSON.stringify({ quietHours: null, listingsPerDay: 500, importPollMinutes: 0 }) });
    await t.db.updateTable('job').set({ created_at: new Date(Date.now() - 21 * HOUR) } as object).where('type', '=', 'import_listings').execute();
    await scheduler.tick();
    const second = (await claim()).body;
    expect(second.payload.maxListings).toBe(1005);
    await post(`/worker/jobs/${second.id}/complete`, { result: { listings: [], scanned: 700, reachedEnd: true, complete: false, confirmed: true } });
    const done = await account();
    expect(done.import_finished_at).not.toBeNull();
    // It left out the sold ones, so it was no sales check.
    expect(done.sales_checked_until).toBeNull();
    expect((await shown()).importProgress).toMatchObject({ importing: false, photosLeft: 101 });

    expect((await post(`/accounts/${accountId}/import`, {}, user)).status).toBe(200);
    const third = (await claim()).body;
    // The sold ones stay out, except for those that were up.
    expect(third.payload).toMatchObject({ unsoldOnly: true });
    expect(second.payload.activeExternalIds).toBeUndefined();
    expect(third.payload.maxListings).toBeUndefined();
    const up: string[] = third.payload.activeExternalIds;
    expect(up).toHaveLength(101);
    const [one] = listings(0, 1);
    await post(`/worker/jobs/${third.id}/complete`, { result: { listings: [{ ...one, externalId: up[0], status: 'sold' }], scanned: 700, reachedEnd: true, complete: false, confirmed: true } });
    expect(await t.db.selectFrom('listing').select('status').where('external_id', '=', up[0]!).executeTakeFirstOrThrow()).toEqual({ status: 'sold' });
    expect((await account()).sales_checked_until).toBeNull();

    // Deleted ones never turn up.
    await t.db.updateTable('listing').set({ last_seen_at: new Date(Date.now() - 80 * HOUR) }).where('external_id', '=', up[1]!).execute();
    expect((await post(`/accounts/${accountId}/import`, {}, user)).status).toBe(200);
    const left: string[] = (await claim()).body.payload.activeExternalIds;
    expect(left).toHaveLength(99);
    expect(left).not.toContain(up[1]);
  });

  it("isn't done until it is sure to have read everything", async () => {
    await scheduler.tick();
    const read = async (result: object) => {
      const job = (await claim()).body;
      await post(`/worker/jobs/${job.id}/complete`, { result: { scanned: 16, reachedEnd: true, complete: false, confirmed: false, listings: [], ...result } });
      return job;
    };
    expect((await read({ listings: listings(0, 16) })).payload.unsoldOnly).toBe(true);
    expect((await shown()).importProgress).toMatchObject({ importing: true, unconfirmed: true, canImport: true, running: false });
    expect(await account()).toMatchObject({ import_finished_at: null, sales_checked_until: null, import_unconfirmed: 16 });
    // Reading it again needn't wait for tomorrow. The same number is no proof.
    expect((await post(`/accounts/${accountId}/import`, {}, user)).status).toBe(200);
    // From a worker that is too old to say, neither.
    expect((await t.db.selectFrom('alert').select('message').executeTakeFirstOrThrow()).message).toContain('it found 16');
    await read({ confirmed: undefined });
    expect((await account()).import_finished_at).toBeNull();
    // Someone who knows can say so.
    const patch = await app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}`, headers: user, payload: { allListingsRead: true } });
    expect(patch.statusCode).toBe(200);
    expect(await account()).toMatchObject({ import_finished_at: expect.any(Date), import_unconfirmed: null });
  });

  it("doesn't end every listing over one empty page", async () => {
    await scheduler.tick();
    const read = async (result: object) => {
      const job = (await claim()).body;
      await post(`/worker/jobs/${job.id}/complete`, { result: { scanned: 0, reachedEnd: true, listings: [], ...result } });
      await post(`/accounts/${accountId}/import`, {}, user);
    };
    const active = async () => (await t.db.selectFrom('listing').select('id').where('status', '=', 'active').execute()).length;
    await read({ listings: listings(0, 5), scanned: 5, complete: false, confirmed: true });
    await read({ complete: true, confirmed: false });
    expect(await active()).toBe(5);
    // Not empty in between: starts over.
    await read({ scanned: 5, complete: false });
    await read({ complete: true, confirmed: false });
    expect(await active()).toBe(5);
    await read({ complete: true, confirmed: false });
    expect(await active()).toBe(0);
  });

  it('reads right away when someone asks, not after the pause that follows a failure', async () => {
    await scheduler.tick();
    const fail = async (code: string) => {
      const job = (await claim()).body;
      await post(`/worker/jobs/${job.id}/fail`, { error: { code, message: 'No.', retryAfterSeconds: 1800 } });
      expect((await claim()).status).toBe(204);
      await post(`/accounts/${accountId}/import`, {}, user);
    };
    await fail('transient');
    await fail('rate_limited');
    expect((await claim()).status).toBe(204);
  });

  it('can be started again after it failed, and says when it does so by itself', async () => {
    await scheduler.tick();
    const job = (await claim()).body;
    await post(`/worker/jobs/${job.id}/fail`, { error: { code: 'error', message: 'The marketplace page crashed.' } });
    const { importProgress } = await shown();
    expect(importProgress).toMatchObject({ importing: true, running: false, canImport: true });
    expect(Math.round((Date.parse(importProgress.nextAt) - Date.now()) / HOUR)).toBe(20);
    const { message } = await t.db.selectFrom('alert').select('message').executeTakeFirstOrThrow();
    expect(message).toBe('The import from Facebook Marketplace stopped. The marketplace page crashed. What it read so far is kept. You can start it again under Marketplaces.');
    expect((await post(`/accounts/${accountId}/import`, {}, user)).status).toBe(200);
  });

  it('keeps what it has when Facebook objects, and finishes the same batch after someone resumes', async () => {
    await set({ settings: JSON.stringify({ quietHours: null, listingsPerDay: 500 }) });
    await scheduler.tick();
    const job = (await claim()).body;
    await post(`/worker/jobs/${job.id}/progress`, { listings: listings(0, 50), scanned: 300 });
    await post(`/worker/jobs/${job.id}/fail`, { error: { code: 'checkpoint', message: 'Facebook asked to slow down.' } });
    expect(await account()).toMatchObject({ status: 'paused', import_scanned: 300 });
    expect((await claim()).status).toBe(204);
    // Photos wait too.
    expect(await s.queue.claim({ executor: 'server', owner: 'x' })).toBeNull();
    expect(await t.db.selectFrom('import_run').select('stats').execute()).toMatchObject([{ stats: { seen: 300, createdItems: 50 } }]);

    await app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}`, headers: user, payload: { status: 'connected' } });
    expect((await claim()).body).toMatchObject({ id: job.id, payload: { maxListings: 500 } });
  });

  it('is called off by a pause', async () => {
    await scheduler.tick();
    const job = (await claim()).body;
    await app.inject({ method: 'PATCH', url: `/api/accounts/${accountId}`, headers: user, payload: { status: 'paused' } });
    expect((await post(`/worker/jobs/${job.id}/progress`, { listings: listings(0, 1), scanned: 1 })).status).toBe(409);
    expect((await post(`/worker/jobs/${job.id}/heartbeat`, { extendSeconds: 60 })).status).toBe(409);
    expect((await claim()).status).toBe(204);
    expect(await t.db.selectFrom('item').select('id').execute()).toHaveLength(0);
  });

  it('still notices the same item listed twice when the two arrive in different batches', async () => {
    await scheduler.tick();
    const job = (await claim()).body;
    const coat = (externalId: string) => ({ externalId, status: 'active', title: 'Pendleton red wool coat size L' });
    await post(`/worker/jobs/${job.id}/progress`, { listings: [coat('a')], scanned: 1 });
    await post(`/worker/jobs/${job.id}/progress`, { listings: [coat('b')], scanned: 2 });
    expect(await t.db.selectFrom('listing').select(['external_id', 'link_state']).orderBy('external_id').execute()).toEqual([
      { external_id: 'a', link_state: 'linked' },
      { external_id: 'b', link_state: 'review' },
    ]);
  });
});

it('sales checks read only the top of the list', async () => {
  await scheduler.tick();
  expect((await claim('check_sales')).body.payload.maxListings).toBe(300);
});

it('takes first photos from the worker, and downloads only the others', async () => {
  await scheduler.tick();
  const job = (await claim()).body;
  const [a, b, twin] = [...listings(0, 2), { ...listings(0, 1)[0]!, externalId: 'twin' }];
  await post(`/worker/jobs/${job.id}/progress`, { listings: [a, b, twin], scanned: 3 });
  const data = (await sharp({ create: { width: 64, height: 48, channels: 3, background: '#357' } }).jpeg().toBuffer()).toString('base64');
  const cover = (l: { externalId: string; photoUrls: string[] }, more = {}) => ({ externalId: l.externalId, url: l.photoUrls[0], data, ...more });
  const send = (...covers: unknown[]) => post(`/worker/jobs/${job.id}/covers`, { covers });
  // Not the photo of that listing, not a listing of ours, not a picture.
  expect((await send(cover(a!, { url: 'https://photos.example/other.jpg' }), cover(a!, { externalId: 'x' }), cover(a!, { data: 'aGVsbG8=' }))).status).toBe(200);
  const stored = () => t.db.selectFrom('photo').select('bytes').where('storage_key', 'is not', null).execute();
  const waiting = () => t.db.selectFrom('job').select('id').where('type', '=', 'fetch_photo').where('status', '=', 'queued').execute();
  expect(await stored()).toHaveLength(0);
  expect(await waiting()).toHaveLength(3);
  expect((await send(cover(a!), cover(twin!))).status).toBe(200);
  expect(await stored()).toHaveLength(1);
  expect(await waiting()).toHaveLength(1);
  expect(await t.db.selectFrom('listing').select('external_id').where('cover_stored', '=', true).execute()).toEqual([{ external_id: 'twin' }]);
  await post(`/worker/jobs/${job.id}/complete`, { result: { listings: [], scanned: 3, reachedEnd: true, complete: false } });
  expect((await send(cover(b!))).status).toBe(409);
});

it('downloads one photo at a time, spaced out, and takes a break when told to slow down', async () => {
  await scheduler.tick();
  const job = (await claim()).body;
  await post(`/worker/jobs/${job.id}/progress`, { listings: listings(0, 5), scanned: 5 });
  let status = 200;
  f.on((r) => r.url.host === 'photos.example', () => new Response('jpeg', { status, headers: { 'content-type': 'image/jpeg' } }));
  const asked = () => f.calls.filter((c) => c.url.host === 'photos.example').length;
  // Let the runner's loop turn a few times.
  const work = async () => {
    runner.start();
    await new Promise((r) => setTimeout(r, 500));
    await runner.stop();
  };
  const later = (ms: number) => t.db.updateTable('job').set({ updated_at: new Date(Date.now() - ms) }).where('type', '=', 'fetch_photo').execute();
  await work();
  expect(asked()).toBe(1);
  status = 429;
  await later(16_000);
  await work();
  expect(asked()).toBe(2);
  await later(60_000);
  await work();
  expect(asked()).toBe(2);
  status = 200;
  await later(61 * 60_000);
  await work();
  expect(asked()).toBe(3);
});

describe('a take-down that can not wait', () => {
  // A made-up marketplace that can hide a listing whatever the reason, and can't wait to.
  const quick = {
    ...facebookDescriptor,
    id: 'quicksale',
    name: 'Quicksale',
    displayName: 'Quicksale',
    jobTypes: ['import_listings', 'check_sales', 'delist'],
    renew: null,
    takeDown: 'any',
    pacing: { ...facebookDescriptor.pacing, urgentTakeDowns: true },
  } as const;
  const both = () =>
    post('/worker/jobs/claim', { capabilities: [{ marketplace: 'facebook', jobTypes: ['import_listings', 'delist'] }, { marketplace: 'quicksale', jobTypes: ['import_listings', 'delist'] }] });
  let quickId: string;
  let item: { id: string; title: string };

  beforeEach(async () => {
    s.registry.registerWorkerMarketplace(quick);
    const h = new Date().getHours();
    const settings = JSON.stringify({ quietHours: { from: h, to: (h + 2) % 24 } });
    quickId = (await t.db.insertInto('marketplace_account').values({ marketplace: 'quicksale', label: 'Quicksale: Robin', status: 'connected', settings }).returning('id').executeTakeFirstOrThrow()).id;
    item = await t.db.insertInto('item').values({ title: 'Brass lamp' }).returning(['id', 'title']).executeTakeFirstOrThrow();
    const up = { item_id: item.id, link_state: 'linked', status: 'active', title: 'Brass lamp', quantity: 1 } as const;
    await t.db.insertInto('listing').values([{ ...up, account_id: quickId, marketplace: 'quicksale', external_id: 'Q1' }, { ...up, account_id: accountId, marketplace: 'facebook', external_id: 'F1' }]).execute();
    await both();
  });

  it('takes a sold item down in the quiet hours too', async () => {
    await set({ settings: (await t.db.selectFrom('marketplace_account').select('settings').where('id', '=', quickId).executeTakeFirstOrThrow()).settings });
    await s.inventory.recordManualSale(item.id, {});
    const taken: string[] = [];
    for (let i = 0; i < 2; i++) {
      const job = (await both()).body;
      expect(job).toMatchObject({ type: 'delist', payload: { reason: 'sold_elsewhere' } });
      taken.push(job.payload.externalId);
      await post(`/worker/jobs/${job.id}/complete`, { result: { outcome: 'ended' } });
    }
    expect(taken.sort()).toEqual(['F1', 'Q1']);
  });

  it('takes an unsold one down too, but that can wait for the morning', async () => {
    await t.db.transaction().execute((trx) => s.inventory.requestDelists(trx, item, { reason: 'manual' }));
    expect(await t.db.selectFrom('job').select(['marketplace', 'priority']).where('type', '=', 'delist').execute()).toEqual([{ marketplace: 'quicksale', priority: 1 }]);
    // Facebook could only call it sold.
    expect(await t.db.selectFrom('alert').select(['kind', 'account_id']).execute()).toEqual([{ kind: 'manual_delist', account_id: accountId }]);
    expect((await both()).status).toBe(204);
  });

  const beat = async (jobId: string) => (await post(`/worker/jobs/${jobId}/heartbeat`, { extendSeconds: 60 })).status;
  const job = (id: string) => t.db.selectFrom('job').select(['status', 'attempts', 'run_after']).where('id', '=', id).executeTakeFirstOrThrow();

  it('calls off a visit that only reads, without counting it as a try', async () => {
    await scheduler.tick();
    const reading = (await both()).body;
    expect(reading).toMatchObject({ marketplace: 'facebook', type: 'import_listings' });
    expect(await beat(reading.id)).toBe(200);
    // Something a person asked for doesn't do that.
    await post(`/accounts/${quickId}/import`, {}, user);
    expect(await beat(reading.id)).toBe(200);
    await s.inventory.recordManualSale(item.id, {});
    expect(await beat(reading.id)).toBe(409);
    const waiting = await job(reading.id);
    expect(waiting).toMatchObject({ status: 'queued', attempts: 0 });
    expect(waiting.run_after.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000);

    // The take-down goes before what that person asked for, and a visit that changes something is left alone.
    const down = (await both()).body;
    expect(down).toMatchObject({ type: 'delist' });
    expect(await beat(down.id)).toBe(200);
  });

  it("leaves a visit alone when ending it wouldn't help", async () => {
    await scheduler.tick();
    const reading = (await both()).body;
    await s.inventory.recordManualSale(item.id, {});
    // A worker that can't take listings down there.
    await post('/worker/jobs/claim', { capabilities: [{ marketplace: 'facebook', jobTypes: ['import_listings'] }] });
    expect(await beat(reading.id)).toBe(200);
    await both();
    // One just came down on each, and the next has to wait some minutes anyway.
    const done = { type: 'delist', executor: 'worker', status: 'succeeded', attempts: 1, payload: '{}' } as const;
    await t.db.insertInto('job').values([{ ...done, marketplace: 'quicksale', account_id: quickId }, { ...done, marketplace: 'facebook', account_id: accountId }]).execute();
    expect(await beat(reading.id)).toBe(200);
    expect(await job(reading.id)).toMatchObject({ status: 'running', attempts: 1 });
  });
});
