import type { ExternalListingInput } from '@openvend/contract';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import type { Account } from '../src/db/schema.js';
import { ServerJobRunner } from '../src/jobs/runner.js';
import { matching } from '../src/inventory/search.js';
import { Scheduler } from '../src/jobs/scheduler.js';
import {
  FetchMock,
  type TestDb,
  createTestDb,
  mockEbayToken,
  seedEbayAccount,
  seedFacebookAccount,
  seedWorker,
  testServices,
  tradingItem,
  tradingOk,
  json,
} from './helpers.js';

let t: TestDb;
let s: Services;
let f: FetchMock;
let ebay: Account;
let fb: Account;
let runner: ServerJobRunner;

const silentLog = { child: () => silentLog, info() {}, warn() {}, error() {}, debug() {} } as never;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.drop());
beforeEach(async () => {
  for (const table of ['alert', 'import_run', 'job', 'sale_event', 'listing', 'photo', 'item', 'marketplace_account', 'worker'] as const) {
    await t.db.deleteFrom(table).execute();
  }
  f = mockEbayToken(new FetchMock());
  s = await testServices(t.db, f.fetch);
  ebay = await seedEbayAccount(s);
  fb = await seedFacebookAccount(s);
  runner = new ServerJobRunner(t.db, s.jobs, s.registry, s.photos, s.push, silentLog, 1);
});

/** Run a worker-side job the way the HTTP protocol would: claim, then complete with a result. */
async function workerCompletes(type: string, accountId: string, result: unknown) {
  await s.jobs.enqueueForAccount(accountId, type as 'import_listings');
  const job = await s.queue.claim({ executor: 'worker', owner: 'w', capabilities: [{ marketplace: 'facebook', jobTypes: [type] }] });
  expect(job).not.toBeNull();
  await s.jobs.hydratePayload(job!);
  return s.jobs.complete(job!, 'w', result, 'worker');
}

/** Run every queued server job (eBay, photo downloads) once. */
async function drainServerJobs(types?: string[]) {
  for (;;) {
    const job = await s.queue.claim({ executor: 'server', owner: 'test', ...(types ? { types } : {}) });
    if (!job) return;
    await runner.execute(job);
  }
}

const fbListing = (o: Partial<ExternalListingInput> & { externalId: string; title: string }): ExternalListingInput => ({
  status: 'active',
  price: { amountCents: 2500, currency: 'USD' },
  photoUrls: [],
  ...o,
});

describe('import', () => {
  it('creates items for unknown listings, with photos downloaded in the background', async () => {
    f.on(
      (r) => r.url.hostname === 'scontent.example',
      () => new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { headers: { 'content-type': 'image/jpeg' } }),
    );
    await workerCompletes('import_listings', fb.id, {
      complete: true,
      confirmed: true,
      listings: [
        fbListing({ externalId: 'fb1', title: 'Mid-century teak side table', photoUrls: ['https://scontent.example/1.jpg', 'https://scontent.example/2.jpg'] }),
      ],
    });
    const items = await t.db.selectFrom('item').selectAll().execute();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Mid-century teak side table', price_cents: 2500, status: 'active', quantity: 1 });
    const listing = await t.db.selectFrom('listing').selectAll().executeTakeFirstOrThrow();
    expect(listing).toMatchObject({ item_id: items[0]!.id, link_state: 'linked', status: 'active', marketplace: 'facebook' });

    await drainServerJobs(['fetch_photo']);
    const photos = await t.db.selectFrom('photo').selectAll().orderBy('position').execute();
    expect(photos.map((p) => [p.position, p.bytes, p.content_type])).toEqual([
      [0, 4, 'image/jpeg'],
      [1, 4, 'image/jpeg'],
    ]);
    const run = await t.db.selectFrom('import_run').selectAll().executeTakeFirstOrThrow();
    expect(run.stats).toMatchObject({ seen: 1, createdItems: 1, needsReview: 0 });
  });

  it('links by SKU, and parks look-alikes for review instead of guessing', async () => {
    const [bySku, lookAlike] = await t.db
      .insertInto('item')
      .values([
        { title: 'Le Creuset dutch oven 5.5qt', sku: 'OV-7' },
        { title: 'Pyrex Butterprint mixing bowl 403', brand: 'Pyrex' },
      ])
      .returning('id')
      .execute();
    await workerCompletes('import_listings', fb.id, {
      complete: true,
      confirmed: true,
      listings: [
        fbListing({ externalId: 'fb1', title: 'Dutch oven', sku: 'ov-7' }),
        fbListing({ externalId: 'fb2', title: 'Vintage Pyrex 403 Butterprint Mixing Bowl', brand: 'Pyrex' }),
      ],
    });
    const listings = await t.db.selectFrom('listing').selectAll().orderBy('external_id').execute();
    expect(listings[0]).toMatchObject({ external_id: 'fb1', item_id: bySku!.id, link_state: 'linked' });
    expect(listings[1]).toMatchObject({ external_id: 'fb2', item_id: null, link_state: 'review' });
    expect(listings[1]!.match_candidates[0]!.itemId).toBe(lookAlike!.id);
    expect(await t.db.selectFrom('item').select('id').execute()).toHaveLength(2);
    const alerts = await t.db.selectFrom('alert').select('kind').execute();
    expect(alerts.map((a) => a.kind)).toEqual(['import_review']);

    // The human confirms the suggestion.
    await s.inventory.linkListing(listings[1]!.id, lookAlike!.id);
    const linked = await t.db.selectFrom('listing').selectAll().where('id', '=', listings[1]!.id).executeTakeFirstOrThrow();
    expect(linked).toMatchObject({ item_id: lookAlike!.id, link_state: 'linked', match_candidates: [] });
  });

  it('fills in photos and empty details on an item linked by SKU, without overwriting', async () => {
    const item = await t.db
      .insertInto('item')
      .values({ title: 'My own title', sku: 'OV-9', brand: 'Mine' })
      .returningAll()
      .executeTakeFirstOrThrow();
    await workerCompletes('import_listings', fb.id, {
      complete: true,
      confirmed: true,
      listings: [
        fbListing({
          externalId: 'fb1',
          title: 'Their title',
          sku: 'ov-9',
          brand: 'Theirs',
          size: 'L',
          description: '<p>Soft wool</p>',
          photoUrls: ['https://scontent.example/9.jpg'],
        }),
      ],
    });
    const after = await t.db.selectFrom('item').selectAll().where('id', '=', item.id).executeTakeFirstOrThrow();
    expect(after).toMatchObject({ title: 'My own title', brand: 'Mine', size: 'L', description: 'Soft wool', price_cents: 2500 });
    const photos = await t.db.selectFrom('photo').select('source_url').where('item_id', '=', item.id).execute();
    expect(photos.map((p) => p.source_url)).toEqual(['https://scontent.example/9.jpg']);
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'fetch_photo').execute()).toHaveLength(1);

    // An item that already has photos keeps only its own.
    await workerCompletes('import_listings', fb.id, {
      complete: true,
      confirmed: true,
      listings: [fbListing({ externalId: 'fb2', title: 'Again', sku: 'OV-9', photoUrls: ['https://scontent.example/10.jpg'] })],
    });
    expect(await t.db.selectFrom('photo').select('id').where('item_id', '=', item.id).execute()).toHaveLength(1);
  });

  it('can turn a reviewed listing into a new item instead', async () => {
    await t.db.insertInto('item').values({ title: 'Red wool coat' }).execute();
    await workerCompletes('import_listings', fb.id, { complete: true, confirmed: true, listings: [fbListing({ externalId: 'fb1', title: 'Red wool coat size L' })] });
    const l = await t.db.selectFrom('listing').selectAll().executeTakeFirstOrThrow();
    expect(l.link_state).toBe('review');
    const { item } = await s.inventory.createItemFromListing(l.id);
    expect(item.title).toBe('Red wool coat size L');
    expect(await t.db.selectFrom('item').select('id').execute()).toHaveLength(2);
  });

  it('refreshes known listings and ends the ones that disappeared from a complete import', async () => {
    await workerCompletes('import_listings', fb.id, {
      complete: true,
      confirmed: true,
      listings: [fbListing({ externalId: 'fb1', title: 'Lamp' }), fbListing({ externalId: 'fb2', title: 'Vase' })],
    });
    await workerCompletes('import_listings', fb.id, {
      complete: true,
      confirmed: true,
      listings: [fbListing({ externalId: 'fb1', title: 'Brass lamp', price: { amountCents: 1800, currency: 'USD' } })],
    });
    const ls = await t.db.selectFrom('listing').selectAll().orderBy('external_id').execute();
    expect(ls.map((l) => [l.external_id, l.title, l.price_cents, l.status])).toEqual([
      ['fb1', 'Brass lamp', 1800, 'active'],
      ['fb2', 'Vase', 2500, 'ended'],
    ]);
    // Re-imports never duplicate items.
    expect(await t.db.selectFrom('item').select('id').execute()).toHaveLength(2);
  });

  it('leaves missing listings alone when the import was partial', async () => {
    await workerCompletes('import_listings', fb.id, { complete: true, confirmed: true, listings: [fbListing({ externalId: 'fb1', title: 'Lamp' })] });
    await workerCompletes('import_listings', fb.id, { complete: false, listings: [] });
    expect((await t.db.selectFrom('listing').select('status').executeTakeFirstOrThrow()).status).toBe('active');
  });

  it('rejects a malformed worker result', async () => {
    await expect(workerCompletes('import_listings', fb.id, { listings: [{ title: 'no id' }] })).rejects.toThrow(/Invalid job result/);
  });

  it('imports eBay listings through the server runner', async () => {
    f.trading('GetMyeBaySelling', () =>
      tradingOk(
        'GetMyeBaySelling',
        `<ActiveList><ItemArray>${tradingItem({ id: '2001', title: 'Coach leather bag' })}</ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult></ActiveList>`,
      ),
    );
    f.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '2001', title: 'Coach leather bag', brand: 'Coach', price: '60.00' })));
    await s.jobs.enqueueForAccount(ebay.id, 'import_listings');
    await drainServerJobs(['import_listings']);
    const job = await t.db.selectFrom('job').selectAll().where('type', '=', 'import_listings').executeTakeFirstOrThrow();
    expect(job.status).toBe('succeeded');
    expect(job.result).toMatchObject({ complete: true, count: 1, stats: { createdItems: 1 } });
    expect(job.payload).toMatchObject({ accountId: ebay.id, knownExternalIds: [] });
    const item = await t.db.selectFrom('item').selectAll().executeTakeFirstOrThrow();
    expect(item).toMatchObject({ title: 'Coach leather bag', brand: 'Coach', price_cents: 6000 });
  });
});

describe('sales and delisting', () => {
  const settings = (value: Record<string, unknown>) =>
    t.db.updateTable('marketplace_account').set({ settings: JSON.stringify(value) }).where('id', '=', fb.id).execute();
  beforeEach(async () => {
    await seedWorker(s);
  });

  /** One item listed on both eBay and Facebook. */
  async function crossListed() {
    const item = await t.db.insertInto('item').values({ title: 'Wool coat', price_cents: 5000 }).returningAll().executeTakeFirstOrThrow();
    const [eb, fbl] = await t.db
      .insertInto('listing')
      .values([
        { account_id: ebay.id, marketplace: 'ebay', item_id: item.id, link_state: 'linked', external_id: '3001', status: 'active', title: 'Wool coat', quantity: 1, data: JSON.stringify({ extra: { listingType: 'FixedPriceItem' } }) },
        { account_id: fb.id, marketplace: 'facebook', item_id: item.id, link_state: 'linked', external_id: 'fb9', status: 'active', title: 'Wool coat', quantity: 1, url: 'https://www.facebook.com/marketplace/item/fb9/' },
      ])
      .returningAll()
      .execute();
    return { item, eb: eb!, fbl: fbl! };
  }

  it('an eBay order sells the item and queues a Facebook delist for the worker', async () => {
    const { item, fbl } = await crossListed();
    f.on(
      (r) => r.url.pathname === '/sell/fulfillment/v1/order',
      () =>
        json({
          total: 1,
          orders: [{ orderId: 'o1', creationDate: '2026-12-19T10:00:00.000Z', lineItems: [{ lineItemId: 'l1', legacyItemId: '3001', quantity: 1, lineItemCost: { value: '50.0', currency: 'USD' } }] }],
        }),
    );
    await s.jobs.enqueueForAccount(ebay.id, 'check_sales');
    await drainServerJobs(['check_sales']);

    const sold = await t.db.selectFrom('item').selectAll().where('id', '=', item.id).executeTakeFirstOrThrow();
    expect(sold).toMatchObject({ status: 'sold', quantity: 0 });
    const sale = await t.db.selectFrom('sale_event').selectAll().executeTakeFirstOrThrow();
    expect(sale).toMatchObject({ item_id: item.id, source: 'api', external_order_id: 'o1', price_cents: 5000 });

    const delist = await t.db.selectFrom('job').selectAll().where('type', '=', 'delist').executeTakeFirstOrThrow();
    expect(delist).toMatchObject({ executor: 'worker', marketplace: 'facebook', listing_id: fbl.id, priority: 6 });
    expect(delist.payload).toMatchObject({ externalId: 'fb9', reason: 'sold_elsewhere', url: 'https://www.facebook.com/marketplace/item/fb9/' });

    // The worker delists it.
    const claimed = await s.queue.claim({ executor: 'worker', owner: 'w', capabilities: [{ marketplace: 'facebook', jobTypes: ['delist'] }] });
    await s.jobs.complete(claimed!, 'w', { outcome: 'ended' }, 'worker');
    const ended = await t.db.selectFrom('listing').selectAll().where('id', '=', fbl.id).executeTakeFirstOrThrow();
    expect(ended).toMatchObject({ status: 'ended', delist_requested_at: null });

    const account = await t.db.selectFrom('marketplace_account').selectAll().where('id', '=', ebay.id).executeTakeFirstOrThrow();
    expect(account.sales_checked_until).not.toBeNull();
  });

  it('keeps up with what is pending on Facebook', async () => {
    const pending = async () =>
      (await t.db.selectFrom('listing').select(['external_id', 'pending']).orderBy('external_id').execute()).flatMap((l) => (l.pending ? [l.external_id] : []));
    const listings = [fbListing({ externalId: 'p1', title: 'Teapot', pending: true }), fbListing({ externalId: 'p2', title: 'Skateboard' })];
    await workerCompletes('import_listings', fb.id, { complete: false, listings });
    expect(await pending()).toEqual(['p1']);
    const found = await matching(s, { pending: true });
    expect(found.total).toBe(1);
    // A worker that is too old to say changes nothing.
    await workerCompletes('import_listings', fb.id, { complete: false, listings: [fbListing({ externalId: 'p1', title: 'Teapot' })] });
    expect(await pending()).toEqual(['p1']);
    await workerCompletes('check_sales', fb.id, { pending: { p1: false, p2: true, other: true }, checkedUntil: new Date().toISOString() });
    expect(await pending()).toEqual(['p2']);
    // Sold: not pending any more.
    await workerCompletes('check_sales', fb.id, { statusUpdates: [{ externalId: 'p2', status: 'sold' }], checkedUntil: new Date().toISOString() });
    expect((await matching(s, { pending: true })).total).toBe(0);
  });

  it('a Facebook "sold" status ends the eBay listing through the API', async () => {
    const { item, eb } = await crossListed();
    await workerCompletes('check_sales', fb.id, {
      sales: [],
      statusUpdates: [{ externalId: 'fb9', status: 'sold' }],
      checkedUntil: new Date().toISOString(),
    });
    expect((await t.db.selectFrom('item').select('status').where('id', '=', item.id).executeTakeFirstOrThrow()).status).toBe('sold');

    f.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '3001', title: 'Wool coat' })));
    f.trading('EndFixedPriceItem', () => tradingOk('EndFixedPriceItem', '<ItemID>3001</ItemID>'));
    await drainServerJobs(['delist']);
    expect(f.tradingCalls('EndFixedPriceItem')).toHaveLength(1);
    const l = await t.db.selectFrom('listing').selectAll().where('id', '=', eb.id).executeTakeFirstOrThrow();
    expect(l.status).toBe('ended');
  });

  it('is idempotent: the same order twice sells the item once', async () => {
    const { item } = await crossListed();
    const sale = { externalListingId: '3001', orderId: 'o1', lineId: 'l1', quantity: 1, soldAt: new Date().toISOString(), cancelled: false };
    await t.db.transaction().execute((trx) => s.inventory.recordSale(trx, ebay.id, sale, 'api'));
    const again = await t.db.transaction().execute((trx) => s.inventory.recordSale(trx, ebay.id, sale, 'api'));
    expect(again.duplicate).toBe(true);
    expect(await t.db.selectFrom('sale_event').select('id').execute()).toHaveLength(1);
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'delist').execute()).toHaveLength(1);
    expect((await t.db.selectFrom('item').select('quantity').where('id', '=', item.id).executeTakeFirstOrThrow()).quantity).toBe(0);
  });

  const order = { externalListingId: '3001', orderId: 'o1', lineId: 'l1', quantity: 1, soldAt: new Date().toISOString(), cancelled: false };
  const record = (sale: Parameters<typeof s.inventory.recordSale>[2]) =>
    t.db.transaction().execute((trx) => s.inventory.recordSale(trx, ebay.id, sale, 'api'));
  const itemRow = (id: string) => t.db.selectFrom('item').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const listingRow = (id: string) => t.db.selectFrom('listing').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  it('puts the item back when eBay cancels the order, and calls off delists that have not run', async () => {
    const { item, eb, fbl } = await crossListed();
    await record(order);
    expect(await itemRow(item.id)).toMatchObject({ status: 'sold', quantity: 0 });

    await record({ ...order, cancelled: true });
    expect(await itemRow(item.id)).toMatchObject({ status: 'active', quantity: 1, sold_at: null });
    expect(await listingRow(eb.id)).toMatchObject({ status: 'ended', sold_at: null });
    expect(await listingRow(fbl.id)).toMatchObject({ status: 'active', delist_requested_at: null });
    const delist = await t.db.selectFrom('job').select('status').where('type', '=', 'delist').executeTakeFirstOrThrow();
    expect(delist.status).toBe('cancelled');
    const sale = await t.db.selectFrom('sale_event').selectAll().executeTakeFirstOrThrow();
    expect(sale).toMatchObject({ cancelled: true, applied_quantity: 1 });
    expect(sale.cancelled_at).toBeInstanceOf(Date);
    const alert = await t.db.selectFrom('alert').selectAll().where('kind', '=', 'sale_cancelled').executeTakeFirstOrThrow();
    expect(alert.message).toContain('is available again (quantity 1)');

    // eBay keeps reporting the cancelled order: nothing more happens.
    await record({ ...order, cancelled: true });
    expect(await itemRow(item.id)).toMatchObject({ quantity: 1 });
  });

  it('lists where to relist when the delist already ran', async () => {
    const { item, fbl } = await crossListed();
    await record(order);
    const claimed = await s.queue.claim({ executor: 'worker', owner: 'w', capabilities: [{ marketplace: 'facebook', jobTypes: ['delist'] }] });
    await s.jobs.complete(claimed!, 'w', { outcome: 'ended' }, 'worker');
    expect(await listingRow(fbl.id)).toMatchObject({ status: 'ended' });

    const sale = await t.db.selectFrom('sale_event').select('id').executeTakeFirstOrThrow();
    const out = await s.inventory.cancelSale(sale.id);
    expect(out).toMatchObject({ cancelled: true, restoredQuantity: 1, itemAvailable: true, delistsCalledOff: 0 });
    expect(out.relistOn.map((l) => l.marketplace)).toEqual(['ebay', 'facebook']);
    expect(await itemRow(item.id)).toMatchObject({ status: 'active', quantity: 1 });
    const alert = await t.db.selectFrom('alert').selectAll().where('kind', '=', 'sale_cancelled').executeTakeFirstOrThrow();
    expect(alert.message).toContain('Relist it on eBay, Facebook Marketplace');

    expect(await s.inventory.cancelSale(sale.id)).toMatchObject({ cancelled: false, restoredQuantity: 0 });
  });

  it('after a hand delist, clears the take-down mark and says to relist only if it came down', async () => {
    await settings({ takeDown: false });
    const { item, fbl } = await crossListed();
    await record(order);
    expect(await listingRow(fbl.id)).toMatchObject({ status: 'active' });
    expect((await listingRow(fbl.id)).delist_requested_at).toBeInstanceOf(Date);
    expect((await t.db.selectFrom('alert').select('kind').execute()).map((a) => a.kind)).toContain('manual_delist');

    await record({ ...order, cancelled: true });
    expect(await itemRow(item.id)).toMatchObject({ status: 'active', quantity: 1 });
    expect(await listingRow(fbl.id)).toMatchObject({ status: 'active', delist_requested_at: null });
    const open = await t.db.selectFrom('alert').select(['kind', 'message']).where('resolved_at', 'is', null).execute();
    expect(open.map((a) => a.kind)).not.toContain('manual_delist');
    const msg = open.find((a) => a.kind === 'sale_cancelled')!.message;
    expect(msg).toContain('Relist it on eBay.');
    expect(msg).toContain('If you took it down from Facebook Marketplace by hand, put it back up there.');
  });

  it('records an unpaid eBay order as a sale awaiting payment, then clears it once paid', async () => {
    const { item } = await crossListed();
    let payment = 'PENDING';
    f.on(
      (r) => r.url.pathname === '/sell/fulfillment/v1/order',
      () =>
        json({
          total: 1,
          orders: [{ orderId: 'o1', creationDate: '2026-12-19T10:00:00.000Z', orderPaymentStatus: payment, lineItems: [{ lineItemId: 'l1', legacyItemId: '3001', quantity: 1 }] }],
        }),
    );
    await s.jobs.enqueueForAccount(ebay.id, 'check_sales');
    await drainServerJobs(['check_sales']);
    expect(await itemRow(item.id)).toMatchObject({ status: 'sold', quantity: 0 });
    expect(await t.db.selectFrom('sale_event').selectAll().executeTakeFirstOrThrow()).toMatchObject({ awaiting_payment: true });

    payment = 'PAID';
    await t.db.updateTable('marketplace_account').set({ sales_checked_until: null }).where('id', '=', ebay.id).execute();
    await s.jobs.enqueueForAccount(ebay.id, 'check_sales');
    await drainServerJobs(['check_sales']);
    expect(await t.db.selectFrom('sale_event').selectAll().executeTakeFirstOrThrow()).toMatchObject({ awaiting_payment: false, cancelled: false });
  });

  describe('a listing marked sold because its item sold elsewhere', () => {
    const facebookSays = (status: string) =>
      workerCompletes('import_listings', fb.id, { listings: [{ externalId: 'fb9', status, title: 'Wool coat' }], complete: false, confirmed: true });
    const claimDelist = () => s.queue.claim({ executor: 'worker', owner: 'w', capabilities: [{ marketplace: 'facebook', jobTypes: ['delist'] }] });
    const alerts = async () =>
      (await t.db.selectFrom('alert').select('kind').where('resolved_at', 'is', null).orderBy('kind').execute()).map((a) => a.kind);
    const sales = async () => (await t.db.selectFrom('sale_event').select('marketplace').orderBy('created_at').execute()).map((x) => x.marketplace);

    it("isn't a second sale when a person did it", async () => {
      await settings({ takeDown: false });
      const { item, fbl } = await crossListed();
      await record(order);
      expect(await alerts()).toEqual(['manual_delist']);
      await facebookSays('sold');
      expect(await sales()).toEqual(['ebay']);
      expect(await listingRow(fbl.id)).toMatchObject({ status: 'ended', delist_requested_at: null });
      expect(await alerts()).toEqual([]);

      // Nor after the order fell through and the item is for sale again.
      await record({ ...order, cancelled: true });
      await facebookSays('sold');
      expect(await itemRow(item.id)).toMatchObject({ status: 'active', quantity: 1 });
      expect(await sales()).toEqual(['ebay']);

      // Put back up there, it can sell for real.
      await facebookSays('active');
      expect(await listingRow(fbl.id)).toMatchObject({ status: 'active', taken_down_at: null });
      await facebookSays('sold');
      expect(await sales()).toEqual(['ebay', 'facebook']);
      expect(await itemRow(item.id)).toMatchObject({ status: 'sold', quantity: 0 });
    });

    it("asks when it can't know: first seen sold after the order fell through", async () => {
      await settings({ takeDown: false });
      const { item, fbl } = await crossListed();
      await record(order);
      await record({ ...order, cancelled: true });
      await facebookSays('sold');
      expect(await itemRow(item.id)).toMatchObject({ status: 'active', quantity: 1 });
      expect(await listingRow(fbl.id)).toMatchObject({ status: 'ended' });
      expect(await alerts()).toEqual(['sale_cancelled', 'unmatched_sale']);
    });

    it("isn't a second sale when the worker did it", async () => {
      const { item } = await crossListed();
      await record(order);
      await s.jobs.complete((await claimDelist())!, 'w', { outcome: 'ended' }, 'worker');
      await facebookSays('sold');
      await record({ ...order, cancelled: true });
      await facebookSays('sold');
      expect(await sales()).toEqual(['ebay']);
      expect(await itemRow(item.id)).toMatchObject({ status: 'active', quantity: 1 });
    });

    it('counts as done when the worker clicked and then failed', async () => {
      const { fbl } = await crossListed();
      await record(order);
      const first = await claimDelist();
      await s.jobs.fail(first!, 'w', { code: 'transient', message: 'Lost the page', acted: true });
      // A later failure before any click doesn't erase that.
      await t.db.updateTable('job').set({ run_after: new Date(0) }).where('id', '=', first!.id).execute();
      await s.jobs.fail((await claimDelist())!, 'w', { code: 'transient', message: 'Offline' });
      await t.db.updateTable('job').set({ run_after: new Date(0) }).where('id', '=', first!.id).execute();
      await s.jobs.complete((await claimDelist())!, 'w', { outcome: 'sold' }, 'worker');
      expect(await listingRow(fbl.id)).toMatchObject({ status: 'ended' });
      expect(await alerts()).toEqual([]);
    });

    it('is done, without an alert, when the worker finds it sold or gone already', async () => {
      for (const outcome of ['sold', 'already_ended']) {
        const { fbl } = await crossListed();
        await s.inventory.recordManualSale(fbl.item_id!, {});
        const job = (await claimDelist())!;
        await t.db.insertInto('alert').values({ kind: 'delist_failed', message: 'x', listing_id: fbl.id }).execute();
        await s.jobs.complete(job, 'w', { outcome }, 'worker');
        expect(await listingRow(fbl.id)).toMatchObject({ status: 'ended', delist_requested_at: null });
        expect(await t.db.selectFrom('alert').select('kind').where('resolved_at', 'is', null).execute()).toEqual([]);
        await t.db.deleteFrom('listing').execute();
      }
    });

    it('is a double sale when nobody had touched it yet', async () => {
      const { fbl } = await crossListed();
      await record(order);
      await facebookSays('sold');
      expect(await sales()).toEqual(['ebay', 'facebook']);
      expect(await listingRow(fbl.id)).toMatchObject({ status: 'sold' });
      expect(await alerts()).toEqual(['double_sale']);
      expect(await claimDelist()).toBeNull();
    });
  });

  describe('taking down through a browser', () => {
    const delists = async () => (await t.db.selectFrom('job').select('status').where('type', '=', 'delist').where('marketplace', '=', 'facebook').execute()).map((j) => j.status);
    const alerts = async () => (await t.db.selectFrom('alert').select('kind').execute()).map((a) => a.kind);

    it.each([
      ['someone switched it off', async () => settings({ takeDown: false })],
      ['the worker is an older one', async () => {
        await t.db.deleteFrom('worker').execute();
        await seedWorker(s, ['import_listings', 'check_sales']);
      }],
      ['another worker holds the login', async () => {
        const old = await seedWorker(s, ['import_listings', 'check_sales']);
        await t.db.updateTable('marketplace_account').set({ worker_id: old }).where('id', '=', fb.id).execute();
      }],
    ])('is left to a person when %s', async (_, arrange) => {
      await arrange();
      await crossListed();
      await record(order);
      expect(await delists()).toEqual([]);
      expect(await alerts()).toEqual(['manual_delist']);
    });

    it("is left to a person when the item didn't sell: it would be marked sold", async () => {
      const { item } = await crossListed();
      await s.inventory.requestDelists(t.db, item, { reason: 'manual' });
      expect(await delists()).toEqual([]);
      expect(await alerts()).toEqual(['manual_delist']);
    });

    it('goes to a person once switched off', async () => {
      await crossListed();
      await record(order);
      expect(await delists()).toEqual(['queued']);
      const sched = new Scheduler(t.db, s.jobs, s.registry, s.posting, s.inventory, s.details, s.renew, s.secondLook, s.answering, silentLog);
      await sched.tick();
      expect(await delists()).toEqual(['queued']);
      await settings({ takeDown: false });
      await sched.tick();
      expect(await delists()).toEqual(['cancelled']);
      expect(await alerts()).toEqual(['manual_delist']);
    });
  });

  it('a hand-recorded sale can be called off from the app', async () => {
    const { item } = await crossListed();
    await s.inventory.recordManualSale(item.id, { priceCents: 4000 });
    const sale = await t.db.selectFrom('sale_event').select('id').executeTakeFirstOrThrow();
    const out = await s.inventory.cancelSale(sale.id);
    expect(out).toMatchObject({ cancelled: true, restoredQuantity: 1, itemAvailable: true, delistsCalledOff: 2 });
    expect(await itemRow(item.id)).toMatchObject({ status: 'active', quantity: 1 });
    expect(await t.db.selectFrom('job').select('status').where('status', '!=', 'cancelled').where('type', '=', 'delist').execute()).toHaveLength(0);
    await expect(s.inventory.cancelSale('00000000-0000-0000-0000-000000000000')).rejects.toThrow();
  });

  it('puts back only what a sale took when the item was oversold', async () => {
    const { item } = await crossListed();
    await s.inventory.recordManualSale(item.id, {});
    await record(order); // the eBay listing sold too: a double sale; nothing left to take
    const [first, second] = await t.db.selectFrom('sale_event').selectAll().orderBy('created_at').execute();
    expect([first!.applied_quantity, second!.applied_quantity]).toEqual([1, 0]);
    expect(await s.inventory.cancelSale(second!.id)).toMatchObject({ restoredQuantity: 0, itemAvailable: false });
    expect(await itemRow(item.id)).toMatchObject({ status: 'sold', quantity: 0 });
  });

  it('leaves an archived item alone', async () => {
    const { item } = await crossListed();
    await record(order);
    await t.db.updateTable('item').set({ status: 'archived' }).where('id', '=', item.id).execute();
    await record({ ...order, cancelled: true });
    expect(await itemRow(item.id)).toMatchObject({ status: 'archived', quantity: 0 });
  });

  it('keeps listings up while quantity remains', async () => {
    const { item } = await crossListed();
    await t.db.updateTable('item').set({ quantity: 2 }).where('id', '=', item.id).execute();
    await s.inventory.recordManualSale(item.id, {});
    const after = await t.db.selectFrom('item').selectAll().where('id', '=', item.id).executeTakeFirstOrThrow();
    expect(after).toMatchObject({ quantity: 1, status: 'active' });
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'delist').execute()).toHaveLength(0);
  });

  it('a manual sale delists everywhere', async () => {
    const { item } = await crossListed();
    const out = await s.inventory.recordManualSale(item.id, { priceCents: 4000 });
    expect(out).toMatchObject({ itemSoldOut: true, delistJobs: 2 });
    const jobs = await t.db.selectFrom('job').select(['marketplace', 'executor']).where('type', '=', 'delist').orderBy('marketplace').execute();
    expect(jobs).toEqual([
      { marketplace: 'ebay', executor: 'server' },
      { marketplace: 'facebook', executor: 'worker' },
    ]);
  });

  it('flags a double sale when the other listing had already sold', async () => {
    const { item, eb } = await crossListed();
    await s.inventory.recordManualSale(item.id, {});
    f.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '3001', title: 'Wool coat', status: 'Completed', sold: 1 })));
    await drainServerJobs(['delist']);
    const l = await t.db.selectFrom('listing').selectAll().where('id', '=', eb.id).executeTakeFirstOrThrow();
    expect(l.status).toBe('sold');
    expect((await t.db.selectFrom('alert').select('kind').execute()).map((a) => a.kind)).toContain('double_sale');
  });

  it('a sale for an unknown listing triggers an import', async () => {
    await t.db.transaction().execute((trx) =>
      s.inventory.recordSale(trx, ebay.id, { externalListingId: '9999', orderId: 'o9', lineId: 'l9', quantity: 1, soldAt: new Date().toISOString(), cancelled: false }, 'api'),
    );
    expect(await t.db.selectFrom('job').select('type').where('type', '=', 'import_listings').execute()).toHaveLength(1);
    expect((await t.db.selectFrom('alert').select('kind').execute()).map((a) => a.kind)).toContain('unmatched_sale');
  });

  it('linking an already-sold review listing sells the item and delists the rest', async () => {
    const { item, eb } = await crossListed();
    // An imported Facebook listing that sold, waiting in review.
    const review = await t.db
      .insertInto('listing')
      .values({ account_id: fb.id, marketplace: 'facebook', link_state: 'review', external_id: 'fb10', status: 'sold', title: 'Wool coat', sold_at: new Date() })
      .returningAll()
      .executeTakeFirstOrThrow();
    await s.inventory.linkListing(review.id, item.id);
    expect((await t.db.selectFrom('item').select('status').where('id', '=', item.id).executeTakeFirstOrThrow()).status).toBe('sold');
    const delists = await t.db.selectFrom('job').select('listing_id').where('type', '=', 'delist').execute();
    expect(delists.map((d) => d.listing_id).sort()).toEqual(
      [eb.id, (await t.db.selectFrom('listing').select('id').where('external_id', '=', 'fb9').executeTakeFirstOrThrow()).id].sort(),
    );
  });

  it('auth failures pause the account, keep the job, and alert', async () => {
    await crossListed();
    await s.jobs.enqueueForAccount(fb.id, 'check_sales');
    const job = await s.queue.claim({ executor: 'worker', owner: 'w' });
    await s.jobs.fail(job!, 'w', { code: 'checkpoint', message: 'Facebook asked to confirm identity' });
    const acc = await t.db.selectFrom('marketplace_account').selectAll().where('id', '=', fb.id).executeTakeFirstOrThrow();
    expect(acc).toMatchObject({ status: 'paused', status_reason: 'Facebook asked to confirm identity' });
    const after = await t.db.selectFrom('job').selectAll().where('id', '=', job!.id).executeTakeFirstOrThrow();
    expect(after.status).toBe('queued');
    // Not claimable until a human resumes the account.
    expect(await s.queue.claim({ executor: 'worker', owner: 'w' })).toBeNull();
    expect((await t.db.selectFrom('alert').select('kind').execute()).map((a) => a.kind)).toEqual(['checkpoint']);
  });

  it('a delist that keeps failing raises an alert', async () => {
    const { item } = await crossListed();
    await s.inventory.recordManualSale(item.id, {});
    f.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '3001', title: 'Wool coat' })));
    f.trading('EndFixedPriceItem', () => tradingOk('X', '') /* malformed: no EndFixedPriceItemResponse */);
    await t.db.updateTable('job').set({ max_attempts: 1 }).where('marketplace', '=', 'ebay').execute();
    await drainServerJobs(['delist']);
    const job = await t.db.selectFrom('job').selectAll().where('marketplace', '=', 'ebay').executeTakeFirstOrThrow();
    expect(job.status).toBe('failed');
    expect((await t.db.selectFrom('alert').select('kind').execute()).map((a) => a.kind)).toContain('delist_failed');
  });
});

describe('scheduler', () => {
  it('queues sale checks and imports per connected account at the marketplace pace, once', async () => {
    const sched = new Scheduler(t.db, s.jobs, s.registry, s.posting, s.inventory, s.details, s.renew, s.secondLook, s.answering, silentLog);
    const first = await sched.tick();
    expect(first.enqueued).toBe(4); // eBay + Facebook, sales + import each
    const second = await sched.tick();
    expect(second.enqueued).toBe(0);
    const types = await t.db.selectFrom('job').select(['type', 'executor', 'marketplace']).orderBy('marketplace').orderBy('type').execute();
    expect(types).toEqual([
      { type: 'check_sales', executor: 'server', marketplace: 'ebay' },
      { type: 'import_listings', executor: 'server', marketplace: 'ebay' },
      { type: 'check_sales', executor: 'worker', marketplace: 'facebook' },
      { type: 'import_listings', executor: 'worker', marketplace: 'facebook' },
    ]);
  });
});
