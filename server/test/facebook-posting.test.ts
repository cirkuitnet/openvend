import type { JobError } from '@openvend/contract';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { fitPrice } from '../src/inventory/posting.js';
import type { Scheduler } from '../src/jobs/scheduler.js';
import { hashToken } from '../src/lib/crypto.js';
import { FACEBOOK_CATEGORIES, facebookForm } from '../src/marketplaces/facebook/listing.js';
import { facebookDescriptor } from '../src/marketplaces/facebook/descriptor.js';
import { FetchMock, type TestDb, createTestDb, seedFacebookAccount, testApp, testServices } from './helpers.js';

const HOUR = 3600_000;
let t: TestDb;
let s: Services;
let app: FastifyInstance;
let scheduler: Scheduler;
let facebook: string;
let photoFile: Buffer;

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  ({ app, scheduler } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + HOUR * 1000) }).execute();
  // Taken with a phone that notes the place.
  photoFile = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
    .withExif({ IFD0: { Model: 'Phone' }, IFD3: { GPSLatitudeRef: 'N' } })
    .png()
    .toBuffer();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'job', 'listing', 'photo', 'item', 'marketplace_account', 'worker'] as const) await t.db.deleteFrom(table).execute();
  facebook = (await seedFacebookAccount(s)).id;
  await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date(), last_import_at: new Date(), sales_checked_until: new Date() }).execute();
  await seedWorker(['post_listing']);
  await settings({ listItems: true, postHours: { from: 0, to: 0 }, quietHours: null });
});

const seedWorker = (jobTypes: string[]) =>
  t.db
    .insertInto('worker')
    .values({ name: 'w', kind: 'browser', token_hash: hashToken('ovw_worker'), capabilities: JSON.stringify([{ marketplace: 'facebook', jobTypes }]) })
    .execute();
const request = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object, token = 'ovs_user') =>
  app.inject({ method, url: `/api${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) => {
  const res = await request(method, path, payload);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const settings = (values: object) => call('PATCH', `/accounts/${facebook}`, { settings: values });
const posting = async () => (await call('GET', '/accounts'))[0].posting;
const state = async (id: string) => (await call('GET', `/items/${id}`)).marketplaces[0].state;
const toFix = async () => (await call('GET', '/items/to-fix')).items;
const alerts = () => t.db.selectFrom('alert').select(['kind', 'message']).where('resolved_at', 'is', null).orderBy('kind').execute();
const jobRow = (id: string) => t.db.selectFrom('job').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

async function add(fields: object = {}, choice: object = {}): Promise<string> {
  const { id } = await call('POST', '/items', {
    title: 'Wool coat',
    description: 'Warm.',
    priceCents: 2000,
    condition: 'Good',
    category: "Women's coats",
    marketplaces: [{ accountId: facebook, enabled: true, ...choice }],
    ...fields,
  });
  const p = await t.db.insertInto('photo').values({ item_id: id }).returning('id').executeTakeFirstOrThrow();
  await s.photos.write(id, p.id, photoFile, 'image/png');
  return id;
}

// The worker's side.
const claim = async () => {
  const res = await request('POST', '/worker/jobs/claim', { capabilities: [{ marketplace: 'facebook', jobTypes: ['post_listing'] }] }, 'ovw_worker');
  return res.statusCode === 204 ? null : res.json();
};
const tell = async (id: string, what: string, body: object) => (await request('POST', `/worker/jobs/${id}/${what}`, body, 'ovw_worker')).statusCode;
const publish = (id: string) => tell(id, 'progress', { publishing: true });
const fail = (id: string, error: Partial<JobError>) => tell(id, 'fail', { error: { code: 'error', message: 'Lost the page', ...error } });
/** A job whose time has come. */
async function nextPost(hours = 0) {
  await scheduler.tick(new Date(Date.now() + hours * HOUR));
  return claim();
}
const expireLease = async (id: string) => {
  await t.db.updateTable('job').set({ lease_expires_at: new Date(Date.now() - 1000) }).where('id', '=', id).execute();
  await s.jobs.reapExpired();
};

it('asks for whole dollars, since Facebook has no cents', async () => {
  const id = await add({ sku: 'A9' }, { title: 'Coat', priceCents: 1250 });
  expect((await call('GET', `/items/${id}`)).marketplaces[0]).toMatchObject({ ownPriceCents: 1250, priceCents: 1300 });
  expect((await nextPost()).payload.price).toEqual({ amountCents: 1300, currency: 'USD' });
  expect(fitPrice(40, facebookDescriptor.price)).toBe(100);
  expect(fitPrice(1250)).toBe(1250);
});

it('hands the worker everything the form asks, and tracks the listing', async () => {
  const id = await add({ sku: 'A1' }, { title: 'Coat for a neighbour', priceCents: 1800, description: 'Come and see.' });
  await t.db.insertInto('listing').values({ account_id: facebook, marketplace: 'facebook', external_id: '9', title: 'COAT for a  neighbour', status: 'sold', link_state: 'ignored' }).execute();
  const job = await nextPost();
  expect(job.payload).toMatchObject({
    itemId: id,
    title: 'Coat for a neighbour',
    description: 'Come and see.',
    price: { amountCents: 1800, currency: 'USD' },
    details: { categoryId: "Women's clothing & shoes", conditionId: 'Used - Good' },
    knownExternalIds: ['9'],
  });

  const photo = await request('GET', `/worker/jobs/${job.id}/photos/${job.payload.photoIds[0]}`, undefined, 'ovw_worker');
  expect(photo.headers['content-type']).toBe('image/jpeg');
  const meta = await sharp(photo.rawPayload).metadata();
  expect(meta).toMatchObject({ format: 'jpeg', width: 40 });
  expect(meta.exif).toBeUndefined();
  expect((await request('GET', `/worker/jobs/${job.id}/photos/${id}`, undefined, 'ovw_worker')).statusCode).toBe(404);

  expect(await publish(job.id)).toBe(200);
  expect(await tell(job.id, 'complete', { result: { externalId: '77' } })).toBe(200);
  expect(await state(id)).toBe('listed');
  const listing = await t.db.selectFrom('listing').selectAll().where('external_id', '=', '77').executeTakeFirstOrThrow();
  expect(listing).toMatchObject({ item_id: id, status: 'active', title: 'Coat for a neighbour', price_cents: 1800 });
  // It came from here, so there is nothing to copy from it.
  expect(listing.details_read_at).not.toBeNull();
  expect(await alerts()).toEqual([]);
  expect(await nextPost(30)).toBeNull();
});

it('is off until someone switches it on, and no choice where the worker is too old', async () => {
  const id = await add();
  await settings({ listItems: false });
  expect(await posting()).toMatchObject({ canList: true, listItems: false, hold: 'off' });
  expect(await nextPost()).toBeNull();
  await settings({ listItems: true });
  await t.db.deleteFrom('worker').execute();
  await seedWorker(['import_listings', 'check_sales']);
  expect(await posting()).toMatchObject({ canList: false, hold: 'none', nextAt: null });
  await scheduler.tick();
  expect(await t.db.selectFrom('job').select('id').where('type', '=', 'post_listing').execute()).toEqual([]);
  expect(await state(id)).toBe('waiting');
});

it('keeps to the quiet hours and the daily pace', async () => {
  await add();
  await add({ title: 'Hat' });
  const h = new Date().getHours();
  await settings({ quietHours: { from: h, to: (h + 2) % 24 }, postsPerDay: 2 });
  expect(await nextPost()).toBeNull();
  await settings({ quietHours: null });
  const job = await claim();
  await publish(job.id);
  await tell(job.id, 'complete', { result: { externalId: '1' } });
  expect(await nextPost(11)).toBeNull();
  expect(await nextPost(12.1)).not.toBeNull();
});

describe('never a second listing', () => {
  it('says yes to publishing once, whoever asks', async () => {
    await add();
    const { id } = await nextPost();
    expect(await Promise.all([publish(id), publish(id)]).then((a) => a.sort())).toEqual([200, 409]);
    expect(await publish(id)).toBe(409);
  });

  it('tries again by itself only what failed before that', async () => {
    const item = await add();
    const { id } = await nextPost();
    await fail(id, { code: 'transient' });
    expect(await jobRow(id)).toMatchObject({ status: 'queued', attempts: 1 });
    await t.db.updateTable('job').set({ run_after: new Date() }).execute();
    expect((await claim()).id).toBe(id);
    // The worker went away without a word, but it hadn't begun to publish.
    await expireLease(id);
    expect(await jobRow(id)).toMatchObject({ status: 'queued' });
    expect((await claim()).id).toBe(id);
    expect(await publish(id)).toBe(200);
    // Even a failure that is worth a retry otherwise, from a worker that doesn't mention that it acted.
    await fail(id, { code: 'transient', message: 'Timed out' });
    expect(await jobRow(id)).toMatchObject({ status: 'failed', error: { acted: true } });
    expect(await state(item)).toBe('failed');
    // It is under "To fix", so it doesn't raise an alert as well.
    expect(await alerts()).toEqual([]);
    expect(await toFix()).toMatchObject([{ id: item, fixes: [{ kind: 'may_be_up', message: 'Timed out' }] }]);
    expect(await nextPost(48)).toBeNull();
  });

  it.each(['rate_limited', 'checkpoint', 'auth_required'] as const)('not after %s either', async (code) => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await fail(id, { code, acted: true });
    expect(await jobRow(id)).toMatchObject({ status: 'failed' });
    expect(await state(item)).toBe('failed');
    expect((await alerts()).map((a) => a.kind)).toEqual(code === 'rate_limited' ? [] : [code]);
    expect(await toFix()).toMatchObject([{ id: item, fixes: [{ kind: 'may_be_up' }] }]);
    await call('PATCH', `/accounts/${facebook}`, { status: 'connected' });
    expect(await nextPost(48)).toBeNull();
  });

  it('waits for the account at a security check before that', async () => {
    await add();
    const { id } = await nextPost();
    await fail(id, { code: 'checkpoint' });
    expect(await jobRow(id)).toMatchObject({ status: 'queued' });
    expect(await claim()).toBeNull();
    await call('PATCH', `/accounts/${facebook}`, { status: 'connected' });
    expect((await claim()).id).toBe(id);
  });

  it("puts a browser's own words into ones a person can read", async () => {
    const item = await add();
    const { id } = await nextPost();
    await fail(id, { message: 'locator.click: Timeout 20000ms exceeded.' });
    expect((await jobRow(id)).error).toMatchObject({ message: expect.stringContaining("didn't respond") });
    expect(JSON.stringify(await toFix())).not.toContain('locator');
    expect(item).toBeTruthy();
  });

  it("isn't in doubt when the marketplace itself said that nothing went up", async () => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await fail(id, { notUp: true, message: 'It asks for a card first', accountUrl: 'https://example.com/sell/' });
    expect((await jobRow(id)).error).not.toHaveProperty('acted');
    expect(await toFix()).toMatchObject([{ id: item, fixes: [{ kind: expect.not.stringMatching('may_be_up') }] }]);
  });

  it('nor when the worker is never heard from again', async () => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await expireLease(id);
    expect(await jobRow(id)).toMatchObject({ status: 'failed' });
    expect(await state(item)).toBe('failed');
  });

  it('lets a visit that is publishing finish when the account is paused or the job cancelled', async () => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await call('PATCH', `/accounts/${facebook}`, { status: 'paused' });
    expect((await request('POST', `/jobs/${id}/cancel`)).statusCode).toBe(409);
    expect(await tell(id, 'complete', { result: { externalId: '5' } })).toBe(200);
    expect(await state(item)).toBe('listed');
  });

  it('takes one back that is not that far, and then says no', async () => {
    await add();
    const { id } = await nextPost();
    await call('PATCH', `/accounts/${facebook}`, { status: 'paused' });
    expect(await publish(id)).toBe(409);
    expect(await jobRow(id)).toMatchObject({ status: 'queued' });
  });

  it('says no when the item sold or was switched off while the form was filled in', async () => {
    const item = await add();
    const first = await nextPost();
    await call('POST', `/items/${item}/sold`, {});
    expect(await publish(first.id)).toBe(409);
    expect(await jobRow(first.id)).toMatchObject({ status: 'failed' });
    const other = await add({ title: 'Hat' });
    const second = await nextPost(30);
    await call('PATCH', `/items/${other}`, { marketplaces: [{ accountId: facebook, enabled: false }] });
    expect(await publish(second.id)).toBe(409);
    expect(await toFix()).toEqual([]);
  });

  it('is settled once the listing turns up and someone links it', async () => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await fail(id, { acted: true });
    const { id: listing } = await t.db
      .insertInto('listing')
      .values({ account_id: facebook, marketplace: 'facebook', external_id: '8', title: 'Wool coat', status: 'active', link_state: 'review' })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect(await posting()).toMatchObject({ hold: 'check' });
    await call('POST', `/listings/${listing}/link`, { itemId: item });
    expect((await call('GET', `/items/${item}`)).marketplaces[0]).toMatchObject({ state: 'listed', error: null });
    expect(await toFix()).toEqual([]);
    expect(await posting()).toMatchObject({ hold: 'none' });
  });

  it('waits until someone looked whether it is up, whatever else they change', async () => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await fail(id, { acted: true });
    await call('PATCH', `/items/${item}`, { title: 'Another title', marketplaces: [{ accountId: facebook, enabled: true, priceCents: 1000 }] });
    expect(await call('POST', '/items/to-fix/retry')).toEqual({ items: 0 });
    expect(await state(item)).toBe('failed');
    expect(await posting()).toMatchObject({ hold: 'check' });
    await add({ title: 'Hat' });
    expect(await nextPost(48)).toBeNull();

    const settled = await call('POST', `/items/${item}/settle`, { accountId: facebook, isUp: false });
    expect(settled).toMatchObject({ state: 'waiting', error: null, mayBeUp: false });
    expect(await posting()).toMatchObject({ hold: 'none' });
    expect(await nextPost(48)).not.toBeNull();
  });

  it('still asks after the item was switched off, or lost its photo', async () => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await fail(id, { acted: true });
    const listAll = () => call('POST', '/items/bulk/list', { selection: { query: {} }, accountIds: [facebook] });
    await t.db.deleteFrom('photo').execute();
    expect(await listAll()).toEqual({ listings: 0, toFix: 0, skipped: 1 });
    await call('PATCH', `/items/${item}`, { marketplaces: [{ accountId: facebook, enabled: false }] });
    expect(await toFix()).toMatchObject([{ id: item, fixes: [{ kind: 'may_be_up' }] }]);
    expect((await call('GET', `/items/${item}`)).marketplaces[0]).toMatchObject({ state: 'off', mayBeUp: true });
    expect(await listAll()).toEqual({ listings: 0, toFix: 0, skipped: 1 });
    expect(await posting()).toMatchObject({ hold: 'check' });
    await call('POST', `/items/${item}/settle`, { accountId: facebook, isUp: false });
    expect(await toFix()).toEqual([]);
    expect(await posting()).toMatchObject({ hold: 'none' });
  });

  it('leaves it alone when it is up, and lets the others go on', async () => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await fail(id, { acted: true });
    const other = await add({ title: 'Hat' });
    await call('POST', `/items/${item}/settle`, { accountId: facebook, isUp: true });
    // An import finds the listing. Until then nothing lists it again.
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'import_listings').execute()).toHaveLength(1);
    expect(await state(item)).toBe('off');
    expect((await nextPost(48)).payload.itemId).toBe(other);
    expect(await toFix()).toEqual([]);
  });

  it('starts over with "Try again" on the job, once someone looked', async () => {
    const item = await add();
    const { id } = await nextPost();
    await publish(id);
    await fail(id, { acted: true });
    expect((await request('POST', `/jobs/${id}/retry`)).statusCode).toBe(409);
    expect(await jobRow(id)).toMatchObject({ status: 'failed' });
    expect(await toFix()).toMatchObject([{ id: item, fixes: [{ kind: 'may_be_up' }] }]);
    await call('POST', `/items/${item}/settle`, { accountId: facebook, isUp: false });
    await call('POST', `/jobs/${id}/retry`);
    expect((await claim()).id).toBe(id);
    expect(await publish(id)).toBe(200);
  });

  /** An item that failed after the worker began to publish it. */
  const unclear = async (fields: object = {}) => {
    const item = await add(fields);
    const { id } = await nextPost();
    await publish(id);
    await fail(id, { acted: true });
    return item;
  };

  it('still asks after the item was merged into another that is in line too', async () => {
    const keep = await add({ title: 'Winter coat', status: 'draft' });
    const other = await unclear();
    await call('POST', `/items/${keep}/merge`, { otherId: other });
    expect(await toFix()).toMatchObject([{ id: keep, fixes: [{ kind: 'may_be_up' }] }]);
    expect(await posting()).toMatchObject({ hold: 'check' });
    expect(await nextPost(48)).toBeNull();
  });

  it('checks for a sale of a listing that Facebook is still reviewing', async () => {
    const listing = (external_id: string, status: 'active' | 'unknown' | 'ended') => ({ account_id: facebook, marketplace: 'facebook', external_id, title: 'x', status, link_state: 'ignored' as const });
    await t.db.insertInto('listing').values([listing('1', 'active'), listing('2', 'unknown'), listing('3', 'ended')]).execute();
    const { id } = await t.db.insertInto('job').values({ type: 'check_sales', account_id: facebook, executor: 'worker', marketplace: 'facebook' }).returning('id').executeTakeFirstOrThrow();
    const { activeExternalIds } = await s.jobs.hydratePayload(await jobRow(id));
    expect((activeExternalIds as string[]).sort()).toEqual(['1', '2']);
  });

  it('is settled when the item is merged with the one that has the listing', async () => {
    const keep = await add({ title: 'Winter coat', status: 'draft' }, { enabled: false });
    const other = await unclear();
    await t.db
      .insertInto('listing')
      .values({ account_id: facebook, marketplace: 'facebook', external_id: '8', title: 'Wool coat', status: 'active', link_state: 'linked', item_id: keep })
      .execute();
    await call('POST', `/items/${keep}/merge`, { otherId: other });
    expect(await toFix()).toEqual([]);
    expect(await posting()).toMatchObject({ hold: 'none' });
  });

  it('knows its listing again after the item sold elsewhere', async () => {
    const item = await unclear();
    await call('POST', `/items/${item}/sold`, {});
    const found = { externalId: '8', title: 'Wool coat', status: 'active' as const, photoUrls: [] };
    await t.db.transaction().execute((trx) =>
      s.importer.apply(trx, facebook, { listings: [found], complete: false, reachedEnd: false }, { source: 'worker' }),
    );
    expect(await t.db.selectFrom('item').select('id').execute()).toEqual([{ id: item }]);
    const listing = await t.db.selectFrom('listing').selectAll().executeTakeFirstOrThrow();
    expect(listing).toMatchObject({ link_state: 'review', match_candidates: [{ itemId: item }] });
    await call('POST', `/listings/${listing.id}/link`, { itemId: item });
    expect(await toFix()).toEqual([]);
  });
});

it('stops after several failures in a row, but not for what an item lacks', async () => {
  const lacking = [];
  for (let i = 0; i < 4; i++) lacking.push(await add({ title: `No condition ${i}`, condition: null }));
  // They wait for the answer, and don't use up a turn.
  expect(await state(lacking[0]!)).toBe('needs_details');
  expect(await nextPost()).toBeNull();
  expect(await t.db.selectFrom('job').select('id').where('type', '=', 'post_listing').execute()).toEqual([]);
  expect(await toFix()).toHaveLength(4);
  expect(await posting()).toMatchObject({ hold: 'none', waiting: 0, incomplete: 4 });

  const fine = [];
  for (let i = 0; i < 4; i++) fine.push(await add({ title: `Fine ${i}` }));
  for (let i = 0; i < 3; i++) await fail((await nextPost(i * 30)).id, { message: 'Looks different' });
  expect(await posting()).toMatchObject({ hold: 'check', nextAt: null });
  expect(await nextPost(400)).toBeNull();
  expect(await call('GET', '/items/to-fix')).toMatchObject({ total: 7, failed: 3 });

  // One button for all of them.
  expect(await call('POST', '/items/to-fix/retry')).toEqual({ items: 3 });
  expect(await posting()).toMatchObject({ hold: 'none', waiting: 4 });
  expect(await nextPost(400)).not.toBeNull();
});

describe('what Facebook asks', () => {
  const of = (title: string, category?: string, condition?: string) => facebookForm({ title, category, condition }, {}).details;

  it('comes from the item, never better than it says', () => {
    expect(of('x', 'Furniture').categoryId).toBe('Furniture');
    expect(of('x', "Clothing, Shoes & Accessories:Women:Women's Clothing:Coats, Jackets & Vests").categoryId).toBe("Women's clothing & shoes");
    expect(of('Levis 501 jeans mens 34').categoryId).toBe("Men's clothing & shoes");
    expect(of('Toddler dress 3T').categoryId).toBe('Baby & kids');
    expect(of('Black dress size 8').categoryId).toBe("Women's clothing & shoes");
    expect(of('Venus fly trap saplings').categoryId).toBe('Garden');
    expect(of('Thing').categoryId).toBe('Miscellaneous');
    const condition = (c: string) => of('x', undefined, c).conditionId;
    expect(['New', 'NWT', 'New without tags', 'Used – good', 'Pre-owned', 'Fair', 'For parts or not working', 'Whatever'].map(condition)).toEqual([
      'New', 'New', 'Used - Like New', 'Used - Good', 'Used - Good', 'Used - Fair', undefined, undefined,
    ]);
  });

  it('is there for the app, with the choices', async () => {
    const form = await call('POST', '/marketplaces/facebook/prepare', { title: 'Oak table', details: { categoryId: 'Household' } });
    expect(form).toMatchObject({ details: { categoryId: 'Household' }, missing: ['a condition'] });
    expect(form.categories).toEqual([...FACEBOOK_CATEGORIES]);
  });
});

describe('"List now" where a worker posts', () => {
  const listNow = (id: string) => call('POST', `/items/${id}/list-now`, { accountId: facebook });
  const on = async (id: string) => (await call('GET', `/items/${id}`)).marketplaces[0];
  const hour = (from: number) => (new Date().getHours() + from) % 24;
  const seen = (at: Date) => t.db.updateTable('worker').set({ last_seen_at: at }).execute();
  const finish = async (id: string, externalId: string) => {
    expect(await publish(id)).toBe(200);
    expect(await tell(id, 'complete', { result: { externalId } })).toBe(200);
  };

  it('skips the spacing and the daily maximum, and leaves both as they were', async () => {
    await settings({ postsPerDay: 1 });
    const [a, b, c, d] = [await add({ title: 'A' }), await add({ title: 'B' }), await add({ title: 'C' }), await add({ title: 'D' })];
    const first = await nextPost();
    expect(first.payload.itemId).toBe(d);
    expect(await on(d)).toMatchObject({ posting: true, canListNow: false });
    // While the account is busy, others wait behind it, in the order they were asked for.
    expect(await listNow(a)).toMatchObject({ waitsFor: 'next', posting: false });
    await listNow(b);
    await finish(first.id, '1');
    const second = await claim();
    expect(second.payload.itemId).toBe(a);
    await finish(second.id, '2');
    const third = await claim();
    expect(third.payload.itemId).toBe(b);
    await finish(third.id, '3');

    // The day's one automatic post is still the first.
    expect(await nextPost()).toBeNull();
    expect((await nextPost(24)).payload.itemId).toBe(c);
  });

  it('keeps to the posting and quiet hours', async () => {
    await settings({ postHours: { from: hour(2), to: hour(3) } });
    const id = await add();
    const asked = await listNow(id);
    expect(asked).toMatchObject({ waitsFor: 'hours', canListNow: false });
    expect(new Date(asked.waitsUntil).getHours()).toBe(hour(2));
    expect(await nextPost()).toBeNull();
    // Queued in time, but the worker came by at night.
    await settings({ postHours: { from: 0, to: 0 }, quietHours: { from: hour(0), to: hour(2) } });
    expect(await nextPost()).toBeNull();
    expect(await on(id)).toMatchObject({ waitsFor: 'hours' });
    expect(new Date((await on(id)).waitsUntil).getHours()).toBe(hour(2));
    await settings({ quietHours: null });
    expect((await claim()).payload.itemId).toBe(id);
  });

  it('says when the worker is away, and when a failed try comes again', async () => {
    const id = await add();
    await seen(new Date(Date.now() - 10 * 60_000));
    expect(await listNow(id)).toMatchObject({ waitsFor: 'worker' });
    await seen(new Date());
    expect(await on(id)).toMatchObject({ waitsFor: 'next' });
    const job = await claim();
    await fail(job.id, { code: 'transient' });
    const retry = await on(id);
    expect(retry).toMatchObject({ waitsFor: 'retry', canListNow: false });
    expect(new Date(retry.waitsUntil).getTime()).toBeGreaterThan(Date.now());
  });

  it('stays on hold while a listing may or may not be up', async () => {
    const [first, second] = [await add({ title: 'A' }), await add({ title: 'B' })];
    await listNow(first);
    const job = await claim();
    await publish(job.id);
    await fail(job.id, {});
    expect(await state(first)).toBe('failed');
    expect(await listNow(first)).toMatchObject({ state: 'failed', canListNow: false });
    expect(await listNow(second)).toMatchObject({ waitsFor: 'check', canListNow: false });
    expect(await nextPost(30)).toBeNull();
  });
});
