import { sizeAmong } from '@openvend/contract';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { up as writeDownListing } from '../src/db/migrations/0031_listing_default.js';
import { hashToken } from '../src/lib/crypto.js';
import { FACEBOOK_CATEGORIES } from '../src/marketplaces/facebook/listing.js';
import { mercariCategoryFor, mercariForm } from '../src/marketplaces/mercari/listing.js';
import { loadOffers } from '../src/marketplaces/offers.js';
import type { Scheduler } from '../src/jobs/scheduler.js';
import { FetchMock, type TestDb, createTestDb, seedFacebookAccount, testApp, testServices } from './helpers.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let scheduler: Scheduler;
let mercariId: string;
let facebookId: string;
const user = { authorization: 'Bearer ovs_user' };
const worker = { authorization: 'Bearer ovw_worker' };
const CAN = [
  { marketplace: 'mercari', jobTypes: ['import_listings', 'check_sales', 'delist', 'read_details', 'post_listing'] },
  { marketplace: 'facebook', jobTypes: ['delist'] },
];

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  ({ app, scheduler } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + 3600_000_000) }).execute();
  await t.db.insertInto('worker').values({ name: 'w', kind: 'browser', token_hash: hashToken('ovw_worker') }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'sale_event', 'import_run', 'job', 'listing', 'photo', 'item', 'marketplace_account'] as const) await t.db.deleteFrom(table).execute();
  const settings = JSON.stringify({ quietHours: null });
  facebookId = (await seedFacebookAccount(s)).id;
  await t.db.updateTable('marketplace_account').set({ settings }).where('id', '=', facebookId).execute();
  mercariId = (await t.db.insertInto('marketplace_account').values({ marketplace: 'mercari', label: 'Mercari: Robin', status: 'connected', settings }).returning('id').executeTakeFirstOrThrow()).id;
});

const post = async (path: string, payload: object = {}, headers = worker) => {
  const res = await app.inject({ method: 'POST', url: `/api${path}`, headers, payload });
  return { status: res.statusCode, body: res.body ? res.json() : null };
};
const claim = () => post('/worker/jobs/claim', { capabilities: CAN });
const listing = (externalId: string) => t.db.selectFrom('listing').selectAll().where('account_id', '=', mercariId).where('external_id', '=', externalId).executeTakeFirstOrThrow();
const up = (id: string, title: string, cents: number) => ({ externalId: id, url: `https://www.mercari.com/us/item/${id}/`, status: 'active', title, price: { amountCents: cents, currency: 'USD' }, quantity: 1, photoUrls: [] });

/** An item that is up on Mercari and on Facebook. */
async function lamp() {
  const item = await t.db.insertInto('item').values({ title: 'Brass lamp' }).returning(['id', 'title']).executeTakeFirstOrThrow();
  const row = { item_id: item.id, link_state: 'linked', status: 'active', title: 'Brass lamp', quantity: 1 } as const;
  await t.db.insertInto('listing').values([{ ...row, account_id: mercariId, marketplace: 'mercari', external_id: 'm1' }, { ...row, account_id: facebookId, marketplace: 'facebook', external_id: 'F1' }]).execute();
  return item;
}

it('shows up as a marketplace that reads, and offers nothing it can not do', async () => {
  const all = (await app.inject({ url: '/api/marketplaces', headers: user })).json() as { id: string }[];
  expect(all.find((m) => m.id === 'mercari')).toMatchObject({ name: 'Mercari', executor: 'worker', auth: 'browser_session', jobTypes: ['import_listings', 'check_sales', 'delist', 'read_details', 'post_listing'], canRenew: false });
  const [account] = ((await app.inject({ url: '/api/accounts', headers: user })).json() as { id: string; posting: { canList: boolean }; canTakeDown?: boolean }[]).filter((a) => a.id === mercariId);
  expect(account!.posting.canList).toBe(false);
});

it('imports what is for sale, and believes Mercari that a listing is gone', async () => {
  await lamp();
  await post(`/accounts/${mercariId}/import`, {}, user);
  const job = (await claim()).body;
  expect(job).toMatchObject({ marketplace: 'mercari', type: 'import_listings', payload: { unsoldOnly: true } });
  const done = await post(`/worker/jobs/${job.id}/complete`, {
    result: { listings: [up('m2', 'Wool blanket', 2400)], scanned: 1, reachedEnd: true, confirmed: true, complete: true },
  });
  expect(done.status).toBe(200);
  expect(await listing('m2')).toMatchObject({ status: 'active', title: 'Wool blanket', price_cents: 2400 });
  // Not for sale any more. Whether it sold is for the sales check to say.
  expect(await listing('m1')).toMatchObject({ status: 'ended' });
  expect(await t.db.selectFrom('sale_event').selectAll().execute()).toEqual([]);
});

it('counts an order once, and takes the item down where else it is up', async () => {
  const item = await lamp();
  await scheduler.tick();
  let job = (await claim()).body;
  while (job.type !== 'check_sales') {
    await post(`/worker/jobs/${job.id}/complete`, { result: { listings: [up('m1', 'Brass lamp', 4500)], scanned: 1, reachedEnd: true, confirmed: true, complete: true } });
    job = (await claim()).body;
  }
  expect(job.payload.since).toEqual(expect.any(String));
  const sale = { externalListingId: 'm1', orderId: 'b0a1', lineId: 'b0a1', quantity: 1, price: { amountCents: 4465, currency: 'USD' }, soldAt: new Date().toISOString() };
  const result = { sales: [sale], statusUpdates: [], checkedUntil: new Date().toISOString() };
  expect((await post(`/worker/jobs/${job.id}/complete`, { result })).status).toBe(200);

  expect(await t.db.selectFrom('sale_event').select(['marketplace', 'external_order_id', 'price_cents', 'item_id']).execute()).toEqual([
    { marketplace: 'mercari', external_order_id: 'b0a1', price_cents: 4465, item_id: item.id },
  ]);
  expect(await listing('m1')).toMatchObject({ status: 'sold' });
  expect((await t.db.selectFrom('item').select('status').where('id', '=', item.id).executeTakeFirstOrThrow()).status).toBe('sold');
  expect((await claim()).body).toMatchObject({ marketplace: 'facebook', type: 'delist', payload: { externalId: 'F1', reason: 'sold_elsewhere' } });

  // The next look finds the same order again.
  const again = await s.inventory.recordSale(t.db, mercariId, { ...sale, cancelled: false, awaitingPayment: false }, 'worker');
  expect(again.duplicate).toBe(true);
  expect(await t.db.selectFrom('sale_event').select('id').execute()).toHaveLength(1);
});

it('takes a listing down there when its item sold elsewhere, at night too', async () => {
  const item = await lamp();
  await t.db.deleteFrom('listing').where('account_id', '=', facebookId).execute(); // It would come down just as soon.
  await claim(); // The worker says what it can do.
  await t.db.deleteFrom('job').execute();
  await t.db.updateTable('marketplace_account').set({ settings: JSON.stringify({ quietHours: { from: 0, to: 24 } }) }).where('id', '=', mercariId).execute();
  await s.inventory.recordManualSale(item.id, {});
  expect(await t.db.selectFrom('alert').select('kind').where('account_id', '=', mercariId).execute()).toEqual([]);
  const job = (await claim()).body;
  expect(job).toMatchObject({ marketplace: 'mercari', type: 'delist', payload: { externalId: 'm1', reason: 'sold_elsewhere' } });
  expect((await post(`/worker/jobs/${job.id}/complete`, { result: { outcome: 'ended', message: 'Deactivated' } })).status).toBe(200);
  expect(await listing('m1')).toMatchObject({ status: 'ended', delist_requested_at: null });
});

it('looks for sales at night too, and does nothing else then', async () => {
  const night = JSON.stringify({ quietHours: { from: 0, to: 24 } });
  await t.db.updateTable('marketplace_account').set({ settings: night, import_finished_at: new Date() }).execute();
  await claim();
  await t.db.deleteFrom('job').execute();
  for (const id of [facebookId, mercariId]) {
    await s.jobs.enqueueForAccount(id, 'import_listings', { priority: -1 });
    await s.jobs.enqueueForAccount(id, 'check_sales');
  }
  const job = (await claim()).body;
  expect(job).toMatchObject({ marketplace: 'mercari', type: 'check_sales' });
  await t.db.updateTable('job').set({ status: 'succeeded' }).where('id', '=', job.id).execute();
  // Facebook's checks, and both imports, wait for the morning.
  expect((await claim()).status).toBe(204);

  // So hours without one at night means that something is wrong there, and not on Facebook.
  await t.db.updateTable('marketplace_account').set({ sales_checked_until: new Date(Date.now() - 4 * 3600_000) }).execute();
  const shown = (await app.inject({ url: '/api/accounts', headers: user })).json() as { id: string; salesCheckLate: boolean }[];
  expect(shown.find((a) => a.id === mercariId)!.salesCheckLate).toBe(true);
  expect(shown.find((a) => a.id === facebookId)!.salesCheckLate).toBe(false);
});

it('says two buyers may be waiting when the listing had a buyer there too', async () => {
  const item = await lamp();
  await t.db.deleteFrom('listing').where('account_id', '=', facebookId).execute(); // It would come down just as soon.
  await claim();
  await t.db.deleteFrom('job').execute();
  await s.inventory.recordManualSale(item.id, {});
  const job = (await claim()).body;
  expect(job).toMatchObject({ marketplace: 'mercari', type: 'delist' });
  // "Deactivate" was clicked, and Mercari says sold all the same: a click can't do that.
  await t.db.updateTable('job').set({ error: JSON.stringify({ code: 'transient', message: 'x', acted: true }) }).where('id', '=', job.id).execute();
  expect((await post(`/worker/jobs/${job.id}/complete`, { result: { outcome: 'sold', message: 'It has a buyer on Mercari' } })).status).toBe(200);
  expect(await listing('m1')).toMatchObject({ status: 'sold' });
  expect(await t.db.selectFrom('alert').select(['kind', 'message']).where('account_id', '=', mercariId).execute()).toEqual([
    { kind: 'double_sale', message: expect.stringContaining('sold on Mercari too') },
  ]);
  // The order itself is read next, ahead of the hourly look.
  expect((await claim()).body).toMatchObject({ marketplace: 'mercari', type: 'check_sales' });
});

it("doesn't speak of two buyers when the listing was coming down for another reason", async () => {
  const item = await lamp();
  await claim();
  await t.db.deleteFrom('job').execute();
  await app.inject({ method: 'POST', url: `/api/items/${item.id}/delist`, headers: user, payload: {} });
  let job = (await claim()).body;
  while (job.marketplace !== 'mercari') job = (await claim()).body;
  expect(job).toMatchObject({ type: 'delist', payload: { reason: 'manual' } });
  await post(`/worker/jobs/${job.id}/complete`, { result: { outcome: 'sold', message: 'It has a buyer on Mercari' } });
  expect(await listing('m1')).toMatchObject({ status: 'sold' });
  expect(await t.db.selectFrom('alert').select('kind').where('account_id', '=', mercariId).execute()).toEqual([]);
  expect(await t.db.selectFrom('job').select('priority').where('account_id', '=', mercariId).where('type', '=', 'check_sales').where('status', '=', 'queued').execute()).toEqual([{ priority: 5 }]);
});

it('asks a person to take it down when that is switched off, and says that it hides listings', async () => {
  const item = await lamp();
  await claim();
  await t.db.deleteFrom('job').execute();
  const [account] = ((await app.inject({ url: '/api/accounts', headers: user })).json() as { id: string; takeDown: unknown }[]).filter((a) => a.id === mercariId);
  expect(account!.takeDown).toMatchObject({ enabled: true, perDay: 20, hides: true });
  await t.db.updateTable('marketplace_account').set({ settings: JSON.stringify({ takeDown: false }) }).where('id', '=', mercariId).execute();
  await s.inventory.recordManualSale(item.id, {});
  expect(await t.db.selectFrom('alert').select(['kind', 'account_id']).where('account_id', '=', mercariId).execute()).toEqual([{ kind: 'manual_delist', account_id: mercariId }]);
  expect(await t.db.selectFrom('job').select('id').where('account_id', '=', mercariId).where('type', '=', 'delist').execute()).toEqual([]);
});

it('opens each listing once and fills in what the item lacks', async () => {
  const item = await lamp();
  await t.db.updateTable('marketplace_account').set({ last_import_at: new Date() }).where('id', '=', mercariId).execute();
  await claim();
  await t.db.deleteFrom('job').execute();
  expect(await s.details.visitNext(await t.db.selectFrom('marketplace_account').selectAll().where('id', '=', mercariId).executeTakeFirstOrThrow())).toBe(true);
  const job = (await claim()).body;
  expect(job).toMatchObject({ marketplace: 'mercari', type: 'read_details', payload: { externalIds: ['m1'] } });
  const details = [{ externalId: 'm1', description: 'Solid brass, rewired.', condition: 'Good', brand: 'Stiffel', category: 'Home > Lighting > Lamps', categoryId: '77', photoUrls: [], attributes: { 'Shipping weight': '5 lb' } }];
  expect((await post(`/worker/jobs/${job.id}/complete`, { result: { details, unread: [] } })).status).toBe(200);
  expect(await t.db.selectFrom('item').select(['description', 'brand', 'category']).where('id', '=', item.id).executeTakeFirstOrThrow()).toEqual({
    description: 'Solid brass, rewired.',
    brand: 'Stiffel',
    category: 'Home > Lighting > Lamps',
  });
  expect((await listing('m1')).details_read_at).not.toBeNull();
});

it('works out the category, condition, brand and size from the item, and asks for what it can not tell', () => {
  const skirt = mercariForm({ title: 'CRZ YOGA skirt', category: 'Women > Athletic apparel > Athletic Skirts', condition: 'Used - like new', brand: 'CRZ YOGA', size: 'L' }, {});
  expect(skirt.details).toEqual({ categoryId: 'Women > Athletic apparel', categoryName: 'Women > Athletic apparel', conditionId: 'Like new', aspects: { Brand: ['CRZ YOGA'], Size: ['L'] } });
  expect(skirt.fields.map((f) => [f.id, f.options.length, !!f.needs])).toEqual([['category', 297, true], ['condition', 5, true], ['Brand', 0, false], ['Size', 0, true]]);
  // Words alone, when only one category has them all.
  expect(mercariCategoryFor({ title: "Women's wool sweater", category: 'Sweaters' })).toBe('Women > Sweaters');
  expect(mercariCategoryFor({ title: 'Wool sweater', category: 'Sweaters' })).toBeUndefined();
  expect(mercariCategoryFor({ title: 'Queen quilt', category: 'Bedding' })).toBe('Home > Bedding');
  expect(mercariCategoryFor({ title: 'Thing', category: 'Miscellaneous' })).toBeUndefined();
  // What Facebook calls clothes says nothing about shoes, and video games aren't video.
  for (const name of FACEBOOK_CATEGORIES) {
    const of = (title: string) => mercariCategoryFor({ title, category: name });
    expect([name, of("Women's gold dress"), of('Gold thing')]).toEqual([name, undefined, { Furniture: 'Home > Furniture', 'Musical Instruments': 'Other > Musical instruments' }[name as string]]);
  }
  expect(mercariCategoryFor({ title: "Women's parka", category: 'Coats & Jackets' })).toBe('Women > Coats & jackets');
  expect(mercariCategoryFor({ title: 'Wendy', category: "Women's Shoes" })).toBe('Women > Shoes');
  expect(mercariCategoryFor({ title: "Women's phone case", category: 'Phone Accessories' })).toBeUndefined();
  // Not the vintage or handmade kind unless it says so, and the last part is what it is.
  for (const category of ['Electronics', 'Electronics > Headphones', 'Consumer Electronics > Cell Phones', 'Pets', 'Music', 'Glass']) {
    expect(mercariCategoryFor({ title: 'Thing', category }) ?? '').not.toMatch(/Vintage|Handmade/);
  }
  const conditionOf = (condition: string) => mercariForm({ title: 'Thing', category: null, brand: null, size: null, condition }, {}).details.conditionId;
  expect(['New (Other)', 'New - damaged box', 'Never worn', 'NWT'].map(conditionOf)).toEqual(['Like new', 'Good', 'New', 'New']);
  // What a person chose or emptied stays.
  const chosen = mercariForm({ title: 'Lamp', brand: 'Stiffel', condition: 'for parts' }, { categoryId: 'Home > Home decor', aspects: { Brand: [] } });
  expect(chosen.details).toMatchObject({ categoryId: 'Home > Home decor', conditionId: 'Poor', aspects: { Brand: [] } });
  const prepared = s.registry.prepare('mercari', { title: 'Lamp' }, {});
  expect(prepared!.missing).toEqual(['a category', 'a condition']);
});

it('takes a size for one of the marketplace\'s own only when it is clear which', () => {
  const sizes = ['S (4-6)', 'L (12-14)', 'XL (16-18)', 'XXL', '2X', '5 (Toddler)', '5 (Big Kid)'];
  const found = ['Large', 'l', 'Size: small', 'XXL', '2X', '2XL', '5 (big kid)', '5', '1XL', '34x30', ''].map((said) => sizeAmong(sizes, said));
  expect(found).toEqual(['L (12-14)', 'L (12-14)', 'S (4-6)', 'XXL', '2X', 'XXL', '5 (Big Kid)', undefined, undefined, undefined, undefined]);
});

it('sends an item to the worker with what the form needs, cut to what Mercari takes', async () => {
  const item = await t.db.insertInto('item').values({ title: 'Brass lamp', description: `${'Solid brass. '.repeat(90)}End`, price_cents: 4500, condition: 'Good', brand: 'Stiffel' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('photo').values({ item_id: item.id, storage_key: 'k', issues: [] }).execute();
  await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date(), settings: JSON.stringify({ quietHours: null, mercari: { freeShipping: false }, postHours: { from: 0, to: 0 } }) }).where('id', '=', mercariId).execute();
  await claim();
  await t.db.deleteFrom('job').execute();
  const account = await t.db.selectFrom('marketplace_account').selectAll().where('id', '=', mercariId).executeTakeFirstOrThrow();
  await t.db.insertInto('item_marketplace').values({ item_id: item.id, account_id: mercariId, enabled: true, details: JSON.stringify({ categoryId: 'Home > Home decor' }) } as never).execute();
  const payload = await s.posting.payload(account, item.id);
  expect(payload).toMatchObject({ title: 'Brass lamp', price: { amountCents: 4500 }, settings: { freeShipping: false }, details: { categoryId: 'Home > Home decor' } });
  expect(payload!.description.length).toBeLessThanOrEqual(1000);
  expect(payload!.description.endsWith('Solid brass.')).toBe(true);
});

it("doesn't raise an alert for an old order of a listing it never knew", async () => {
  const sale = { externalListingId: 'm9', orderId: 'old1', lineId: 'old1', quantity: 1, cancelled: false, awaitingPayment: false };
  await s.inventory.recordSale(t.db, mercariId, { ...sale, soldAt: new Date(Date.now() - 5 * 86_400_000).toISOString() }, 'worker');
  expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([]);
  expect(await t.db.selectFrom('sale_event').select('external_order_id').execute()).toEqual([{ external_order_id: 'old1' }]);
  // One from after it was connected is worth a look.
  await s.inventory.recordSale(t.db, mercariId, { ...sale, orderId: 'new1', lineId: 'new1', soldAt: new Date(Date.now() + 1000).toISOString() }, 'worker');
  expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([{ kind: 'unmatched_sale' }]);
});

it('starts every new account with "Only items I pick", and leaves older accounts as they were', async () => {
  const shown = async () => ((await app.inject({ url: '/api/accounts', headers: user })).json() as { id: string; posting: { listItems: boolean; autoList: boolean; onForNewItems: boolean } }[]);
  for (const a of await shown()) expect(a.posting).toMatchObject({ listItems: true, autoList: false, onForNewItems: false });

  // What the update writes down for accounts from before: eBay listed by itself, the others not at all.
  const ebay = (await t.db.insertInto('marketplace_account').values({ marketplace: 'ebay', label: 'eBay: Robin', status: 'connected', settings: JSON.stringify({ markupPercent: 5 }) }).returning('id').executeTakeFirstOrThrow()).id;
  await t.db.updateTable('marketplace_account').set({ settings: JSON.stringify({ listItems: true }) }).where('id', '=', facebookId).execute();
  await writeDownListing(t.db as never);
  const settings = async (id: string) => (await t.db.selectFrom('marketplace_account').select('settings').where('id', '=', id).executeTakeFirstOrThrow()).settings;
  expect(await settings(ebay)).toEqual({ listItems: true, autoList: true, markupPercent: 5 });
  expect(await settings(mercariId)).toEqual({ listItems: true, autoList: false, quietHours: null });
  // A choice someone made stays, and Facebook listed nothing without one.
  expect(await settings(facebookId)).toEqual({ listItems: true, autoList: false });
  await t.db.updateTable('marketplace_account').set({ settings: '{}' }).where('id', '=', facebookId).execute();
  await writeDownListing(t.db as never);
  expect(await settings(facebookId)).toEqual({ listItems: false, autoList: false });
});

it('counts every form it opened, remembers the sizes that were offered, and asks for one before the next visit', async () => {
  const settings = JSON.stringify({ quietHours: null, postHours: { from: 0, to: 0 }, postsPerDay: 10 });
  await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date(), settings }).where('id', '=', mercariId).execute();
  await claim();
  await t.db.deleteFrom('job').execute();
  const details = JSON.stringify({ categoryId: 'Women > Dresses' });
  const dress = async (title: string, size: string | null) => {
    const { id } = await t.db.insertInto('item').values({ title, description: 'A dress, worn once or twice.', price_cents: 2000, condition: 'Good', size }).returning('id').executeTakeFirstOrThrow();
    await t.db.insertInto('photo').values({ item_id: id, storage_key: title, issues: [] }).execute();
    await t.db.insertInto('item_marketplace').values({ item_id: id, account_id: mercariId, enabled: true, details } as never).execute();
    return id;
  };
  const account = () => t.db.selectFrom('marketplace_account').selectAll().where('id', '=', mercariId).executeTakeFirstOrThrow();
  const on = async (id: string) => (await s.posting.choice(id, await account()))!;
  const none = await dress('Red dress', null);
  expect(await on(none)).toMatchObject({ state: 'needs_details', missing: ['a size'] });
  const odd = await dress('Blue dress', '34x30');
  const large = await dress('Green dress', 'Large');
  await t.db.updateTable('item_marketplace').set({ asked_at: null, enabled: false }).where('item_id', '=', large).execute();

  expect(await s.posting.postNext(await account(), s.registry.get('mercari')!)).toBe(true);
  const job = (await claim()).body;
  expect(job).toMatchObject({ type: 'post_listing', payload: { itemId: odd } });
  const offers = { field: 'Size', categoryId: 'Women > Dresses', options: ['S (4-6)', 'L (12-14)'] };
  await post(`/worker/jobs/${job.id}/fail`, { error: { code: 'unsupported', message: 'Mercari doesn\'t have size "34x30"', needsDetails: true, offers } });

  // A question with choices, not a failure.
  const asked = await app.inject({ url: '/api/items/to-fix', headers: user });
  const sizes = offers.options.map((name) => ({ id: name, name }));
  for (const id of [none, odd]) {
    expect(asked.json().items.find((i: { id: string }) => i.id === id).fixes).toMatchObject([{ kind: 'field', fields: [{ id: 'Size', options: sizes }] }]);
  }
  // That visit was one of the day's ten, so the next waits its turn.
  await t.db.updateTable('item_marketplace').set({ enabled: true }).where('item_id', '=', large).execute();
  expect(await on(large)).toMatchObject({ state: 'waiting' });
  expect(await s.posting.postNext(await account(), s.registry.get('mercari')!)).toBe(false);
  expect(await s.posting.postNext(await account(), s.registry.get('mercari')!, new Date(Date.now() + 3 * 3600_000))).toBe(true);
  const next = (await claim()).body;
  expect(next).toMatchObject({ payload: { itemId: large, details: { aspects: { Size: ['L (12-14)'] } } } });

  // Kept over a restart, and a category without sizes asks for none.
  await post(`/worker/jobs/${next.id}/complete`, { result: { externalId: 'm9', offers: { ...offers, options: [] } } });
  const again = await testServices(t.db, new FetchMock().fetch);
  await loadOffers(t.db, again.registry);
  expect(again.registry.prepare('mercari', { title: 'Dress', condition: 'Good' }, { categoryId: 'Women > Dresses' })!.missing).toEqual([]);
});
