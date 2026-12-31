import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, seedEbayAccount, seedFacebookAccount, seedWorker, testApp, testServices } from './helpers.js';

const DAY = 24 * 3600_000;
let t: TestDb;
let s: Services;
let app: FastifyInstance;
let ebay: string;
let facebook: string;

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  ({ app } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + DAY) }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'job', 'sale_event', 'listing', 'photo', 'item', 'marketplace_account', 'worker'] as const) await t.db.deleteFrom(table).execute();
  ebay = (await seedEbayAccount(s)).id;
  facebook = (await seedFacebookAccount(s)).id;
});

const call = async (method: 'GET' | 'POST' | 'PUT', path: string, payload?: object) => {
  const res = await app.inject({ method, url: `/api${path}`, headers: { authorization: 'Bearer ovs_user' }, ...(payload ? { payload } : {}) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const waiting = async () => (await call('GET', '/sales/to-hand-over')).sales;
const listing = (itemId: string | null, account_id: string, marketplace: string, external_id: string, more: object = {}) =>
  t.db.insertInto('listing').values({ account_id, marketplace, external_id, title: 'Lamp on sale', price_cents: 2500, currency: 'USD', status: 'active', quantity: 1, link_state: itemId ? 'linked' : 'review', item_id: itemId, ...more }).returning('id').executeTakeFirstOrThrow();
const item = async (more: object = {}) =>
  (await t.db.insertInto('item').values({ title: 'Lamp', status: 'active', quantity: 1, price_cents: 3000, ...more }).returning('id').executeTakeFirstOrThrow()).id;
const sell = (externalListingId: string, orderId = 'O1', soldAt = new Date(Date.now() + 1000)) =>
  t.db.transaction().execute((trx) =>
    s.inventory.recordSale(trx, ebay, { externalListingId, orderId, lineId: '1', quantity: 1, price: { amountCents: 2400, currency: 'USD' }, soldAt: soldAt.toISOString(), cancelled: false }, 'api'),
  );

it('keeps what sold until someone says it is done, and takes that back', async () => {
  const id = await item();
  await listing(id, ebay, 'ebay', 'E1');
  const other = await listing(id, facebook, 'facebook', 'F1');
  await sell('E1');
  expect((await call('GET', '/stats')).salesToHandOver).toBe(1);
  const [sale] = await waiting();
  expect(sale).toMatchObject({ itemId: id, title: 'Lamp', marketplace: 'ebay', priceCents: 2400, elsewhere: [{ marketplace: 'facebook' }] });
  // No worker takes Facebook listings down here: someone has to.
  expect(sale.elsewhere[0].state).toBe('up');
  await s.queue.enqueue({ type: 'delist', executor: 'worker', marketplace: 'facebook', accountId: facebook, listingId: other.id, itemId: id, payload: {}, dedupeKey: 'd1' });
  expect((await waiting())[0].elsewhere[0].state).toBe('coming_down');
  await t.db.updateTable('listing').set({ status: 'ended', ended_at: new Date(), delist_requested_at: null }).where('id', '=', other.id).execute();
  expect((await waiting())[0].elsewhere).toEqual([{ marketplace: 'facebook', state: 'down' }]);

  await call('PUT', `/sales/${sale.id}/handed-over`, { handedOver: true });
  expect(await waiting()).toEqual([]);
  await call('PUT', `/sales/${sale.id}/handed-over`, { handedOver: false });
  expect(await waiting()).toHaveLength(1);
});

it('says nothing of listings that were over before, or that stay up because there are more', async () => {
  const one = await item();
  await listing(one, ebay, 'ebay', 'E1');
  await listing(one, facebook, 'facebook', 'F1', { status: 'ended', ended_at: new Date(Date.now() - DAY) });
  await sell('E1');
  const three = await item({ quantity: 3 });
  await listing(three, ebay, 'ebay', 'E2', { quantity: 3 });
  await listing(three, facebook, 'facebook', 'F2');
  await sell('E2', 'O2');
  expect((await waiting()).map((x: { elsewhere: unknown[] }) => x.elsewhere)).toEqual([[], []]);
});

it('leaves out cancelled sales, sales from before the account was here, and what sold in person', async () => {
  const id = await item({ quantity: 5 });
  await listing(id, ebay, 'ebay', 'E1', { quantity: 5 });
  await sell('E1', 'old', new Date(Date.now() - 30 * DAY));
  await call('POST', `/items/${id}/sold`, { priceCents: 1000 });
  expect(await waiting()).toEqual([]);
  // From the days before the account was connected: it may still wait.
  await sell('E1', 'new', new Date(Date.now() - 2 * DAY));
  const [sale] = await waiting();
  await call('POST', `/sales/${sale.id}/cancel`);
  expect(await waiting()).toEqual([]);
});

it('takes an order for the sale someone already told of', async () => {
  const id = await item({ quantity: 3 });
  const l = await listing(id, ebay, 'ebay', 'E1', { quantity: 3 });
  await call('POST', `/items/${id}/sold`, { listingId: l.id });
  const [sale] = await waiting();
  await call('PUT', `/sales/${sale.id}/handed-over`, { handedOver: true });
  await sell('E1', 'O1', new Date(Date.now() - 60_000));
  await sell('E1', 'O1', new Date(Date.now() - 60_000));
  expect(await waiting()).toEqual([]);
  expect(await t.db.selectFrom('sale_event').select(['external_order_id', 'price_cents']).execute()).toEqual([{ external_order_id: 'O1', price_cents: 2400 }]);
  expect((await call('GET', `/items/${id}`)).quantity).toBe(2);
  // One more, ordered later.
  await sell('E1', 'O2');
  expect(await waiting()).toHaveLength(1);
});

it('leads to the item once the listing it sold on has one', async () => {
  const l = await listing(null, ebay, 'ebay', 'E1');
  await sell('E1');
  const id = await item({ title: 'Brass lamp' });
  await t.db.updateTable('listing').set({ item_id: id, link_state: 'linked' }).where('id', '=', l.id).execute();
  expect(await waiting()).toMatchObject([{ itemId: id, title: 'Brass lamp' }]);
});

it('says when sales have not been looked for in too long', async () => {
  const late = async (ago: number | null) => {
    await t.db.updateTable('marketplace_account').set({ sales_checked_until: ago === null ? null : new Date(Date.now() - ago) }).where('id', '=', ebay).execute();
    return (await call('GET', '/accounts')).find((a: { id: string }) => a.id === ebay).salesCheckLate;
  };
  expect(await late(null)).toBe(false);
  expect(await late(15 * 60_000)).toBe(false);
  expect(await late(2 * DAY)).toBe(true);
});

it('shows a sale nobody has linked yet by its listing', async () => {
  await listing(null, ebay, 'ebay', 'E1');
  await sell('E1');
  expect(await waiting()).toMatchObject([{ itemId: null, title: 'Lamp on sale', priceCents: 2400 }]);
});

it('counts what is ready to renew, and finds the same items', async () => {
  await seedWorker(s, ['renew_listings']);
  const set = (settings: object) => t.db.updateTable('marketplace_account').set({ settings: JSON.stringify(settings) }).where('id', '=', facebook).execute();
  const toDo = async () => (await call('GET', '/stats')).itemsToRenew;
  const found = async () => (await call('GET', '/items?renewable=true')).items.map((i: { title: string }) => i.title).sort();
  const old = (days: number) => ({ listed_at: new Date(Date.now() - days * DAY) });
  for (let i = 0; i < 4; i++) await listing(await item({ title: `Old ${i}` }), facebook, 'facebook', `F${i}`, old(20 + i));
  await listing(await item({ title: 'New' }), facebook, 'facebook', 'new', old(0));
  await listing(await item({ title: 'On eBay' }), ebay, 'ebay', 'E1', old(90));
  // Asked for, then sold: takes none of the day's room.
  await listing(await item({ title: 'Gone' }), facebook, 'facebook', 'gone', { status: 'sold', renew_requested_at: new Date() });
  await set({ renewsPerDay: 3 });
  expect(await found()).toEqual(['Old 0', 'Old 1', 'Old 2', 'Old 3']);
  expect(await toDo()).toBe(4);

  // All of what the filter shows, minus one, as in "Select all".
  const except = [(await t.db.selectFrom('item').select('id').where('title', '=', 'Old 0').executeTakeFirstOrThrow()).id];
  expect(await call('POST', '/items/bulk/renew', { selection: { query: { renewable: 'true' }, except } })).toEqual({ listings: 3 });
  // What waits is out of the list, and three are enough for one day.
  expect(await found()).toEqual(['Old 0']);
  expect(await toDo()).toBe(0);
  await set({ renewsPerDay: 4 });
  expect(await toDo()).toBe(1);
  // Nobody has to ask where it happens by itself.
  await set({ autoRenew: true });
  expect(await toDo()).toBe(0);
  expect(await found()).toEqual([]);
});

const soldOnFacebook = async (externalId: string, source: 'worker' | 'api' = 'worker') =>
  t.db.transaction().execute(async (trx) =>
    s.inventory.applyStatusUpdate(trx, await trx.selectFrom('listing').selectAll().where('external_id', '=', externalId).executeTakeFirstOrThrow(), 'sold', source),
  );
const delists = () => t.db.selectFrom('job').selectAll().where('type', '=', 'delist').execute();
const row = (id: string) => t.db.selectFrom('listing').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

it('marks a listing sold on Facebook too when someone says it sold there', async () => {
  await seedWorker(s);
  const id = await item();
  const l = await listing(id, facebook, 'facebook', 'F1');
  expect(await call('POST', `/items/${id}/sold`, { listingId: l.id, priceCents: 2000 })).toEqual({ itemSoldOut: true, delistJobs: 1 });
  const [job] = await delists();
  expect(job).toMatchObject({ listing_id: l.id, status: 'queued' });
  expect(await row(l.id)).toMatchObject({ status: 'active', delist_requested_at: expect.any(Date) });
  // The sale is known as one on Facebook, and there is nowhere else to look.
  expect(await waiting()).toMatchObject([{ marketplace: 'facebook', priceCents: 2000, elsewhere: [] }]);

  await t.db.transaction().execute((trx) => s.inventory.applyDelistResult(trx, l.id, { outcome: 'ended' }, job!));
  expect(await row(l.id)).toMatchObject({ status: 'sold', delist_requested_at: null });
  await soldOnFacebook('F1');
  expect(await waiting()).toHaveLength(1);
  expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([]);
});

it('counts one sale when the seller marked it on Facebook first', async () => {
  await seedWorker(s);
  const id = await item();
  const l = await listing(id, facebook, 'facebook', 'F1');
  await call('POST', `/items/${id}/sold`, { listingId: l.id });
  // A sales check reads it before the job had its turn.
  expect(await soldOnFacebook('F1')).toBe(false);
  expect(await row(l.id)).toMatchObject({ status: 'sold', delist_requested_at: null });
  expect((await delists()).map((j) => j.status)).toEqual(['cancelled']);

  // Or the job finds it so.
  const second = await item();
  const m = await listing(second, facebook, 'facebook', 'F2');
  await call('POST', `/items/${second}/sold`, { listingId: m.id });
  const job = (await delists()).find((j) => j.listing_id === m.id)!;
  await t.db.transaction().execute((trx) => s.inventory.applyDelistResult(trx, m.id, { outcome: 'sold' }, job));
  expect((await row(m.id)).status).toBe('sold');
  expect(await waiting()).toHaveLength(2);
  expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([]);
});

it('leaves Facebook alone while some are left, or when switched off, and still counts one sale', async () => {
  await seedWorker(s);
  const three = await item({ quantity: 3 });
  const l = await listing(three, facebook, 'facebook', 'F1', { quantity: 3 });
  expect(await call('POST', `/items/${three}/sold`, { listingId: l.id })).toEqual({ itemSoldOut: false, delistJobs: 0 });
  await t.db.updateTable('marketplace_account').set({ settings: JSON.stringify({ takeDown: false }) }).where('id', '=', facebook).execute();
  const one = await item();
  const m = await listing(one, facebook, 'facebook', 'F2');
  expect((await call('POST', `/items/${one}/sold`, { listingId: m.id })).delistJobs).toBe(0);
  expect(await delists()).toEqual([]);
  // An import reads it as still up, and later as sold.
  await t.db.updateTable('listing').set({ status: 'active' }).where('id', '=', m.id).execute();
  await soldOnFacebook('F2');
  expect(await waiting()).toHaveLength(2);
});

it('takes the sale back before Facebook was touched', async () => {
  await seedWorker(s);
  const id = await item();
  const l = await listing(id, facebook, 'facebook', 'F1');
  await call('POST', `/items/${id}/sold`, { listingId: l.id });
  const [sale] = await waiting();
  await call('POST', `/sales/${sale.id}/cancel`);
  expect((await delists()).map((j) => j.status)).toEqual(['cancelled']);
  expect(await row(l.id)).toMatchObject({ status: 'active', quantity: 1, delist_requested_at: null });
  expect((await call('GET', `/items/${id}`)).status).toBe('active');
});

it('tries a take-down again, closes its alert, and remembers that it may have worked', async () => {
  await seedWorker(s);
  const id = await item();
  const l = await listing(id, facebook, 'facebook', 'F1');
  await call('POST', `/items/${id}/sold`, {});
  const [job] = await delists();
  const error = { code: 'error', message: 'Lost the page', acted: true };
  await t.db.updateTable('job').set({ status: 'failed', attempts: 1, error: JSON.stringify(error) }).where('id', '=', job!.id).execute();
  await t.db.insertInto('alert').values({ kind: 'delist_failed', message: 'x', account_id: facebook, item_id: id, listing_id: l.id, job_id: job!.id }).execute();
  await call('POST', `/jobs/${job!.id}/retry`);
  expect((await t.db.selectFrom('alert').selectAll().execute())[0]!.resolved_at).not.toBeNull();
  const [again] = await delists();
  expect(again).toMatchObject({ status: 'queued', attempts: 0, priority: 6, error: { acted: true } });
  await t.db.transaction().execute((trx) => s.inventory.applyDelistResult(trx, l.id, { outcome: 'sold' }, again!));
  expect((await row(l.id)).status).toBe('ended');
  expect(await t.db.selectFrom('alert').select('kind').where('resolved_at', 'is', null).execute()).toEqual([]);
});

it('still counts one sale after the item was archived or restocked', async () => {
  await seedWorker(s);
  for (const [i, change] of [{ status: 'archived' }, { status: 'active', quantity: 1 }].entries()) {
    const id = await item();
    const l = await listing(id, facebook, 'facebook', `F${i}`);
    await call('POST', `/items/${id}/sold`, { listingId: l.id });
    await t.db.updateTable('item').set(change as object).where('id', '=', id).execute();
    await soldOnFacebook(`F${i}`);
    expect((await row(l.id)).status).toBe('sold');
    expect(await call('GET', `/items/${id}`)).toMatchObject(change);
  }
  expect(await waiting()).toHaveLength(2);
  expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([]);
});

it('goes on marking it sold there when another sale of the item falls through', async () => {
  await seedWorker(s);
  const id = await item({ quantity: 2 });
  await listing(id, ebay, 'ebay', 'E1', { quantity: 1 });
  const l = await listing(id, facebook, 'facebook', 'F1');
  await sell('E1');
  const [order] = await waiting();
  await call('POST', `/items/${id}/sold`, { listingId: l.id });
  await call('POST', `/sales/${order.id}/cancel`);
  expect((await delists()).map((j) => j.status)).toEqual(['queued']);
  await soldOnFacebook('F1');
  expect(await call('GET', `/items/${id}`)).toMatchObject({ status: 'active', quantity: 1 });
  expect(await waiting()).toHaveLength(1);
});

it('still notices when the last one sells twice', async () => {
  await seedWorker(s);
  const id = await item({ quantity: 2 });
  await listing(id, ebay, 'ebay', 'E1');
  const l = await listing(id, facebook, 'facebook', 'F1');
  await call('POST', `/items/${id}/sold`, { listingId: l.id });
  await t.db.updateTable('listing').set({ status: 'active' }).where('id', '=', l.id).execute();
  await sell('E1');
  expect(await soldOnFacebook('F1')).toBe(true);
  expect((await t.db.selectFrom('alert').select('kind').execute()).map((a) => a.kind)).toContain('double_sale');
  expect(await waiting()).toHaveLength(3);
});

it('lets a listing be when its take-down failed and the sale then fell through', async () => {
  await seedWorker(s);
  const id = await item();
  const l = await listing(id, facebook, 'facebook', 'F1');
  await call('POST', `/items/${id}/sold`, { listingId: l.id });
  const [job] = await delists();
  await t.db.updateTable('job').set({ status: 'failed', attempts: 1, error: JSON.stringify({ code: 'not_found', message: 'x' }) }).where('id', '=', job!.id).execute();
  await t.db.insertInto('alert').values({ kind: 'delist_failed', message: 'x', account_id: facebook, item_id: id, listing_id: l.id, job_id: job!.id }).execute();
  const [sale] = await waiting();
  await call('POST', `/sales/${sale.id}/cancel`);
  expect(await row(l.id)).toMatchObject({ status: 'active', delist_requested_at: null });
  expect(await t.db.selectFrom('alert').select('id').where('kind', '=', 'delist_failed').where('resolved_at', 'is', null).execute()).toEqual([]);
  const refused = await app.inject({ method: 'POST', url: `/api/jobs/${job!.id}/retry`, headers: { authorization: 'Bearer ovs_user' } });
  expect(refused.statusCode).toBe(409);
  // A buyer later is a sale.
  expect(await soldOnFacebook('F1')).toBe(true);
  expect(await waiting()).toHaveLength(1);

  // Sold again meanwhile: trying the old one again means the new one.
  await t.db.insertInto('job').values({ type: 'delist', executor: 'worker', account_id: facebook, listing_id: l.id, dedupe_key: `delist:${l.id}` }).execute();
  const newer = (await delists()).find((j) => j.status === 'queued')!;
  expect((await call('POST', `/jobs/${job!.id}/retry`)).id).toBe(newer.id);
});
