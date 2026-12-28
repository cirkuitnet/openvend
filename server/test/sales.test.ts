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

it('counts and renews what is old enough, within the day', async () => {
  await seedWorker(s, ['renew_listings']);
  const set = (settings: object) => t.db.updateTable('marketplace_account').set({ settings: JSON.stringify(settings) }).where('id', '=', facebook).execute();
  const due = async () => (await call('GET', '/stats')).listingsToRenew;
  for (let i = 0; i < 4; i++) await listing(await item(), facebook, 'facebook', `F${i}`, { listed_at: new Date(Date.now() - (20 + i) * DAY) });
  await listing(await item(), facebook, 'facebook', 'new', { listed_at: new Date() });
  expect(await due()).toBe(4);
  // Asked for, then sold: takes none of the day's room.
  await listing(await item(), facebook, 'facebook', 'gone', { status: 'sold', renew_requested_at: new Date() });
  await set({ autoRenew: true });
  expect(await due()).toBe(0);
  await set({ renewsPerDay: 3 });
  expect(await due()).toBe(3);
  expect(await call('POST', '/renewals/due')).toEqual({ listings: 3 });
  expect(await due()).toBe(0);
  const waits = await t.db.selectFrom('listing').select('external_id').where('renew_requested_at', 'is not', null).where('status', '=', 'active').orderBy('external_id').execute();
  expect(waits.map((l) => l.external_id)).toEqual(['F1', 'F2', 'F3']);
});
