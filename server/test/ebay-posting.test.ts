import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import type { ServerJobRunner } from '../src/jobs/runner.js';
import type { Scheduler } from '../src/jobs/scheduler.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, json, mockEbayToken, seedEbayAccount, testApp, testServices, tradingError, tradingItem, tradingOk } from './helpers.js';

const HOUR = 3600_000;
const headers = { authorization: 'Bearer ovs_user' };
const POLICIES = { shippingPolicyId: '11', paymentPolicyId: '22', returnPolicyId: '33', postalCode: '46201' };

let t: TestDb;
let mock: FetchMock;
let s: Services;
let app: FastifyInstance;
let runner: ServerJobRunner;
let scheduler: Scheduler;
let ebay: string;

const aspect = (name: string, values: string[], o: { required?: boolean; mode?: string; multi?: boolean } = {}) => ({
  localizedAspectName: name,
  aspectConstraint: { aspectRequired: o.required ?? false, aspectMode: o.mode ?? 'FREE_TEXT', itemToAspectCardinality: o.multi ? 'MULTI' : 'SINGLE' },
  aspectValues: values.map((localizedValue) => ({ localizedValue })),
});

beforeAll(async () => {
  t = await createTestDb();
  mock = new FetchMock();
  s = await testServices(t.db, mock.fetch);
  ({ app, runner, scheduler } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + HOUR * 1000) }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'job', 'listing', 'photo', 'item', 'marketplace_account'] as const) await t.db.deleteFrom(table).execute();
  ebay = (await seedEbayAccount(s)).id;
  await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date(), last_import_at: new Date(), sales_checked_until: new Date() }).execute();
  await call('PATCH', `/accounts/${ebay}`, { settings: { listItems: true, ebay: POLICIES, postHours: { from: 0, to: 0 } } });
  mock.calls.length = 0;
  mockEbayToken(mock);
  mock
    .on((r) => r.url.pathname.endsWith('/get_default_category_tree_id'), () => json({ categoryTreeId: '0' }))
    .on(
      (r) => r.url.pathname.endsWith('/get_category_suggestions'),
      () =>
        json({
          categorySuggestions: [
            {
              category: { categoryId: '63862', categoryName: 'Coats, Jackets & Vests' },
              categoryTreeNodeAncestors: [
                { categoryName: "Women's Clothing", categoryTreeNodeLevel: 3 },
                { categoryName: 'Clothing, Shoes & Accessories', categoryTreeNodeLevel: 1 },
                { categoryName: 'Women', categoryTreeNodeLevel: 2 },
              ],
            },
          ],
        }),
    )
    .on(
      (r) => r.url.pathname.endsWith('/get_item_aspects_for_category'),
      () =>
        json({
          aspects: [
            aspect('Brand', ['&amp; Other Stories', 'Pendleton', 'Patagonia'], { required: true }),
            aspect('Size Type', ['Regular', 'Plus'], { required: true, mode: 'SELECTION_ONLY' }),
            aspect('Department', ['Women', 'Men'], { required: true }),
            aspect('Size', ['S', 'M', 'L'], { required: true }),
            aspect('Color', ['Blue', 'Light Blue', 'Gray'], { multi: true }),
            aspect('Season', ['Winter']),
          ],
        }),
    )
    .on(
      (r) => r.url.pathname.endsWith('/get_item_condition_policies'),
      () =>
        json({
          itemConditionPolicies: [
            {
              itemConditionRequired: true,
              itemConditions: [
                { conditionId: '1000', conditionDescription: 'New with tags' },
                { conditionId: '2990', conditionDescription: 'Pre-owned - Excellent' },
                { conditionId: '3000', conditionDescription: 'Pre-owned - Good' },
                { conditionId: '4000', conditionDescription: 'Ungraded', conditionDescriptors: [{ conditionDescriptorConstraint: { usage: 'REQUIRED' } }] },
              ],
            },
          ],
        }),
    )
    .on((r) => r.url.pathname.endsWith('/create_image_from_file'), () => json({ imageUrl: 'https://i.ebayimg.com/1.jpg' }, 201))
    .trading('AddFixedPriceItem', () => tradingOk('AddFixedPriceItem', '<ItemID>110599</ItemID>'));
});

const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) => {
  const res = await app.inject({ method, url: `/api${path}`, headers, ...(payload ? { payload } : {}) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const COAT = { title: 'Pendleton Wool Coat Light Blue', description: 'Warm & cosy.\n\nNo <holes>.', priceCents: 6550, brand: 'pendleton', size: 'medium', condition: 'Used - Like New', sku: 'OV-7' };
async function add(details: object | undefined, fields: object = {}): Promise<string> {
  const { id } = await call('POST', '/items', { ...COAT, ...fields, marketplaces: [{ accountId: ebay, enabled: true, ...(details ? { details } : {}) }] });
  const p = await t.db.insertInto('photo').values({ item_id: id, storage_key: `items/${id}/1.png`, issues: [] }).returning('storage_key').executeTakeFirstOrThrow();
  const file = join(s.config.UPLOAD_DIR, p.storage_key!);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, await sharp({ create: { width: 900, height: 600, channels: 3, background: '#888' } }).png().toBuffer());
  return id;
}
const on = async (id: string) => (await call('GET', `/items/${id}`)).marketplaces[0];
async function round(): Promise<void> {
  await scheduler.tick();
  // Retries wait a while. Not here.
  await t.db.updateTable('job').set({ run_after: new Date(0) }).where('status', '=', 'queued').execute();
  const job = await s.queue.claim({ executor: 'server', owner: 'test', types: ['post_listing'] });
  if (job) await runner.execute(job);
}
const sent = () => mock.tradingCalls('AddFixedPriceItem').map((c) => c.body);
const FULL = { aspects: { 'Size Type': ['Regular'] } };

describe('posting to eBay', () => {
  it('sends the item with its photos, policies, category and specifics', async () => {
    const id = await add({ ...FULL, weightOz: 40 });
    await round();
    const [xml] = sent();
    for (const part of [
      '<Title>Pendleton Wool Coat Light Blue</Title>',
      '<SKU>OV-7</SKU>',
      '<StartPrice currencyID="USD">65.50</StartPrice>',
      '<CategoryID>63862</CategoryID>',
      '<ConditionID>2990</ConditionID>',
      '<PostalCode>46201</PostalCode>',
      '<Country>US</Country>',
      '<PictureURL>https://i.ebayimg.com/1.jpg</PictureURL>',
      '<ShippingProfileID>11</ShippingProfileID>',
      '<PaymentProfileID>22</PaymentProfileID>',
      '<ReturnProfileID>33</ReturnProfileID>',
      '<Name>Brand</Name><Value>Pendleton</Value>',
      '<Name>Size</Name><Value>M</Value>',
      '<Name>Color</Name><Value>Light Blue</Value>',
      '<Name>Department</Name><Value>Women</Value>',
      'unit="lbs">2<',
      'unit="oz">8<',
      `<ApplicationData>${id.replaceAll('-', '')}</ApplicationData>`,
    ]) {
      expect(xml).toContain(part);
    }
    // HTML inside XML.
    expect(xml).toContain('&lt;p&gt;Warm &amp;amp; cosy.&lt;/p&gt;&lt;p&gt;No &amp;lt;holes&amp;gt;.&lt;/p&gt;');
    expect(xml).not.toContain('Season');
    const listing = await t.db.selectFrom('listing').selectAll().executeTakeFirstOrThrow();
    expect(listing).toMatchObject({ item_id: id, external_id: '110599', status: 'active', price_cents: 6550, url: 'https://sandbox.ebay.com/itm/110599' });
  });

  it('says what eBay still needs, and lists nothing', async () => {
    const id = await add(undefined, { condition: null });
    await round();
    expect(sent()).toHaveLength(0);
    expect(mock.calls.some((c) => c.url.pathname.includes('create_image'))).toBe(false);
    expect(await on(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('eBay needs a condition and Size Type') });
    // The item is what has to change, so it isn't offered to try again as it is.
    const res = await app.inject({ method: 'GET', url: '/api/items/to-fix', headers });
    expect(res.json()).toMatchObject({ failed: 0, items: [{ id, fixes: [{ kind: 'item' }] }] });
  });

  it('lists once when an answer gets lost', async () => {
    let tries = 0;
    mock.trading('AddFixedPriceItem', () => {
      if (++tries === 1) throw new TypeError('fetch failed: connection reset');
      return tradingError('AddFixedPriceItem', '488', 'Duplicate UUID used.').replace(
        '</AddFixedPriceItemResponse>',
        '<DuplicateInvocationDetails><InvocationTrackingID>110598</InvocationTrackingID><Status>Success</Status></DuplicateInvocationDetails></AddFixedPriceItemResponse>',
      );
    });
    mock.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '110598', title: 'Coat' })));
    const id = await add(FULL);
    await round();
    expect((await on(id)).state).toBe('waiting');
    await round();
    const uuids = sent().map((x) => /<UUID>([0-9A-F]{32})<\/UUID>/.exec(x)?.[1]);
    expect(uuids).toHaveLength(2);
    expect(uuids[0]).toBe(uuids[1]);
    expect((await on(id)).state).toBe('listed');
    const listings = await t.db.selectFrom('listing').select('external_id').execute();
    expect(listings).toEqual([{ external_id: '110598' }]);
    expect(await t.db.selectFrom('alert').select('id').execute()).toEqual([]);
  });

  it('does not take an ended listing for a live one', async () => {
    mock.trading('AddFixedPriceItem', () => tradingError('AddFixedPriceItem', '488', 'The specified UUID has already been used; isFromSameApplication=1, item ID=110591234567.'));
    mock.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '110591234567', title: 'Coat', status: 'Ended' })));
    const id = await add(FULL);
    await round();
    expect(await on(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('110591234567') });
    expect(await t.db.selectFrom('listing').select('id').execute()).toEqual([]);
  });

  it('recognises its own listing in an import when no answer ever came', async () => {
    const id = await add(FULL, { sku: null });
    await t.db.updateTable('item').set({ sku: null }).execute();
    const item = tradingItem({ id: '110597', title: 'Something else entirely' }).replace('</Item>', `<ApplicationData>${id.replaceAll('-', '')}</ApplicationData></Item>`);
    mock.trading('GetMyeBaySelling', () =>
      tradingOk('GetMyeBaySelling', `<ActiveList><ItemArray>${tradingItem({ id: '110597', title: 'Something else entirely' })}</ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult></ActiveList>`),
    );
    mock.trading('GetItem', () => tradingOk('GetItem', item));
    await s.jobs.enqueueForAccount(ebay, 'import_listings');
    await runner.execute((await s.queue.claim({ executor: 'server', owner: 'test', types: ['import_listings'] }))!);
    expect((await on(id)).state).toBe('listed');
    expect(await t.db.selectFrom('item').select('id').execute()).toHaveLength(1);
  });

  it("shows eBay's reason when it says no", async () => {
    mock.trading('AddFixedPriceItem', () => tradingError('AddFixedPriceItem', '21919303', 'The item specific Fabric Type is missing.'));
    const id = await add(FULL);
    await round();
    expect(await on(id)).toMatchObject({ state: 'failed', error: 'The item specific Fabric Type is missing.' });
  });

  it('waits out a selling limit without blaming the item', async () => {
    mock.trading('AddFixedPriceItem', () => tradingError('AddFixedPriceItem', '21919188', 'You have reached your selling limit.'));
    const id = await add(FULL);
    await round();
    expect((await on(id)).state).toBe('waiting');
    const alerts = await t.db.selectFrom('alert').select(['kind', 'message', 'resolved_at']).execute();
    expect(alerts).toEqual([{ kind: 'post_limit', message: 'You have reached your selling limit. OpenVend tries again later.', resolved_at: null }]);
    mock.trading('AddFixedPriceItem', () => tradingOk('AddFixedPriceItem', '<ItemID>110600</ItemID>'));
    await round();
    expect((await on(id)).state).toBe('listed');
    expect((await t.db.selectFrom('alert').select('resolved_at').executeTakeFirstOrThrow()).resolved_at).not.toBeNull();
  });

  it('lists new items by default, but not the ones from before', async () => {
    await t.db.updateTable('marketplace_account').set({ settings: JSON.stringify({ ebay: POLICIES, postHours: { from: 0, to: 0 } }) }).execute();
    const { id: old } = await call('POST', '/items', { title: 'From before' });
    const id = await add(FULL);
    expect((await call('GET', '/accounts'))[0].posting).toMatchObject({ listItems: true, hold: 'none', waiting: 1 });
    expect((await on(old)).state).toBe('off');
    expect((await on(id)).state).toBe('waiting');
  });

  it('holds everything back until shipping, payment and returns are chosen', async () => {
    await t.db.updateTable('marketplace_account').set({ settings: JSON.stringify({ postHours: { from: 0, to: 0 } }) }).execute();
    await add(FULL);
    await round();
    expect(sent()).toHaveLength(0);
    expect((await call('GET', '/accounts'))[0].posting).toMatchObject({ hold: 'setup', waiting: 1, nextAt: null });

    // Said once, until it is done or someone closes it.
    const open = () => t.db.selectFrom('alert').select(['kind', 'message']).where('resolved_at', 'is', null).execute();
    await call('PATCH', `/accounts/${ebay}`, { settings: { markupPercent: 5 } });
    await call('PATCH', `/accounts/${ebay}`, { settings: { markupPercent: 0 } });
    expect(await open()).toEqual([{ kind: 'posting_setup', message: expect.stringContaining('a shipping, a payment and a return policy') }]);
    await call('PATCH', `/accounts/${ebay}`, { settings: { listItems: false } });
    expect(await open()).toEqual([]);
    await call('PATCH', `/accounts/${ebay}`, { settings: { listItems: true } });
    expect(await open()).toHaveLength(1);
    await call('PATCH', `/accounts/${ebay}`, { settings: { ebay: POLICIES } });
    expect(await open()).toEqual([]);
  });
});

describe('eBay questions for the app', () => {
  it('suggests answers from the item, and keeps what someone chose', async () => {
    const form = await call('POST', '/marketplaces/ebay/prepare', { title: COAT.title, brand: 'Pendleton', size: 'XXL', condition: 'nwt', details: { aspects: { Color: [], Department: ['Men'] } } });
    expect(form.details).toEqual({
      categoryId: '63862',
      categoryName: "Clothing, Shoes & Accessories > Women > Women's Clothing > Coats, Jackets & Vests",
      conditionId: '1000',
      aspects: { Brand: ['Pendleton'], Department: ['Men'] },
    });
    expect(form.missing).toEqual(['Size Type', 'Size']);
    expect(form.aspects.find((x: { name: string }) => x.name === 'Brand').values[0]).toBe('& Other Stories');
    expect(form.conditions.map((c: { id: string }) => c.id)).toEqual(['1000', '2990', '3000']);
  });

  it('finds a category by its number', async () => {
    expect(await call('GET', '/marketplaces/ebay/categories?q=9355')).toEqual([{ id: '9355', name: 'Category 9355', path: '' }]);
  });

  it('lists the policies, or says there are none to list', async () => {
    for (const kind of ['fulfillment', 'payment', 'return']) {
      mock.on((r) => r.url.pathname === `/sell/account/v1/${kind}_policy`, () => json({ [`${kind}Policies`]: [{ name: `My ${kind}`, [`${kind}PolicyId`]: '5' }] }));
    }
    expect(await call('GET', `/accounts/${ebay}/ebay-policies`)).toEqual({
      available: true,
      manageUrl: 'https://www.bizpolicy.sandbox.ebay.com/businesspolicy/manage',
      shipping: [{ id: '5', name: 'My fulfillment' }],
      payment: [{ id: '5', name: 'My payment' }],
      returns: [{ id: '5', name: 'My return' }],
    });
    mock.on((r) => r.url.pathname.startsWith('/sell/account/v1/'), () => json({ errors: [{ errorId: 20403, message: 'The seller is not BP opted in.' }] }, 400));
    expect((await call('GET', `/accounts/${ebay}/ebay-policies`)).available).toBe(false);
  });
});
