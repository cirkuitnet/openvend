import { keepable } from '../src/marketplaces/ebay/answerer.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
            aspect('Size', ['S', 'M', 'L', 'XL'], { required: true }),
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

/** A connected AI. `answer` gets what it was asked, and gives the form's answers. */
async function connectAi(answer: (question: { system: string; text: string; photos: number }) => object | Response) {
  await t.db.insertInto('ai_settings').values({ provider: 'custom', base_url: 'http://ai.test/v1', model: 'm', reads_photos: true, auto_draft: true, smart_search: true }).execute();
  mock
    .on((r) => r.url.host === 'ai.test' && r.method === 'GET', () => json({ object: 'list', data: [{ id: 'm', object: 'model' }] }))
    .on(
      (r) => r.url.host === 'ai.test' && r.method === 'POST',
      (r) => {
        const [system, user] = JSON.parse(r.body).messages;
        const out = answer({ system: system.content, text: user.content.at(-1).text, photos: user.content.length - 1 });
        if (out instanceof Response) return out;
        return json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(out) } }] });
      },
    );
}

/** Someone agrees with everything the AI says. */
async function confirmAll() {
  await t.db.updateTable('item_marketplace').set({ post_error: null }).execute();
  const shownAt = new Date();
  for (const g of await call('GET', '/items/to-fix/groups')) if (g.toCheck) await call('POST', '/items/to-fix/answer', { group: g.key, shownAt, ids: (await call('GET', '/items/to-fix')).items.map((i: any) => i.id) });
}

describe('with a connected AI', () => {
  afterEach(async () => {
    await t.db.deleteFrom('ai_settings').execute();
  });

  it('answers what eBay asks and estimates the weight, then lists the item', async () => {
    let asked = '';
    await connectAi(({ text, photos }) => {
      asked = text;
      expect(photos).toBe(1);
      return {
        answers: [
          { field: 'size type', values: ['regular'], from: 'photo' },
          { field: 'Season', values: ['Winter'], from: 'guess' },
          { field: 'Made up', values: ['x'], from: 'text' },
        ],
        weightOz: 38.2,
      };
    });
    const id = await add(undefined);
    await round();
    // Nobody has seen it.
    expect(sent()).toHaveLength(0);
    await confirmAll();
    await round();
    expect(asked).toContain('Size Type (REQUIRED): Regular | Plus');
    // Already known, so not asked.
    expect(asked).not.toContain('- Department');
    expect(sent()[0]).toContain('<Name>Size Type</Name><Value>Regular</Value>');
    expect(sent()[0]).toContain('unit="oz">7<');
    // Nobody needs a guess where eBay can do without.
    expect(sent()[0]).not.toContain('Season');
    expect(await on(id)).toMatchObject({ state: 'listed', details: { weightOz: 39, suggested: ['weight'], aiFilled: true } });
    // Only what the AI said is kept, so someone can still correct the item.
    expect((await on(id)).details.aspects).toEqual({ 'Size Type': ['Regular'] });
  });

  it('leaves a guess to a person, with the answer ready', async () => {
    let asked = 0;
    await connectAi(() => (asked++, { answers: [{ field: 'Size Type', values: ['Regular'], from: 'text' }, { field: 'Brand', values: ['Patagonia'], from: 'photo' }], weightOz: null }));
    const id = await add(undefined, { brand: null, title: 'Wool Coat Women' });
    await round();
    expect(sent()).toHaveLength(0);
    expect(await on(id)).toMatchObject({ state: 'failed', error: 'Check the brand and size type for eBay', needsDetails: true });
    // The form opens with what the AI said before.
    const form = await call('POST', '/marketplaces/ebay/prepare', { itemId: id, title: 'Wool Coat Women', size: 'M', condition: 'Used - Like New', details: (await on(id)).details });
    expect(form).toMatchObject({ missing: [], details: { check: ['Brand', 'Size Type'], aspects: { Brand: ['Patagonia'], Size: ['M'] }, suggested: ['Brand', 'Size Type'] } });
    // Someone who looked at it settles it.
    const { suggested: _, check: __, ...details } = form.details;
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true, details }] });
    await round();
    expect((await on(id)).state).toBe('listed');
    expect(asked).toBeLessThanOrEqual(2); // Category and form, once.
  });

  it('answers ahead of time, and holds what it answered until someone agrees', async () => {
    let asked = 0;
    await connectAi(() => (asked++, { answers: [{ field: 'Size Type', values: ['Regular'], from: 'photo' }, { field: 'Brand', values: ['Patagonia'], from: 'photo' }], weightOz: 30 }));
    const id = await add(undefined, { brand: null, title: 'Wool Coat Women' });
    expect(await s.answering.run()).toBe(1);
    expect(await s.answering.run()).toBe(0);
    const groups = async () => (await call('GET', '/items/to-fix/groups')).map((g: any) => [g.key, g.toCheck, g.items]);
    expect(await groups()).toEqual([['check:brand', true, 1], ['check:ebay:Size Type', true, 1]]);
    await round();
    expect(sent()).toHaveLength(0);
    // The marks stay when a form sends everything back for something else.
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true, priceCents: 7000, details: (await on(id)).details }] });
    expect(await groups()).toHaveLength(2);

    expect(await call('POST', '/items/to-fix/answer', { shownAt: new Date(), ids: [id], group: 'check:ebay:Size Type' })).toEqual({ items: 1 });
    expect(await call('POST', '/items/to-fix/answer', { shownAt: new Date(), ids: [id], group: 'check:brand', value: 'Pendleton' })).toEqual({ items: 1 });
    expect(await groups()).toEqual([]);
    // Agreeing is nothing new to ask about.
    expect(await s.answering.run()).toBe(0);
    await round();
    expect(sent()[0]).toContain('<Value>Pendleton</Value>');
    expect(sent()[0]).toContain('<Name>Size Type</Name><Value>Regular</Value>');
    expect((await on(id)).state).toBe('listed');
    expect(asked).toBe(1);
  });

  it('takes a category someone looked up, with its name', async () => {
    mock.on((r) => r.url.pathname.endsWith('/get_category_suggestions'), () => json({ categorySuggestions: [{ category: { categoryId: '1', categoryName: 'Posters' } }, { category: { categoryId: '63862', categoryName: 'Coats' } }] }));
    await connectAi(({ text }) => (text.includes('Categories:') ? { id: '63862' } : { answers: [], weightOz: null }));
    const id = await add(undefined, { title: 'Wool Coat Women' });
    await s.answering.run();
    const name = 'Clothing > Baby > Outfits & Sets';
    expect(await call('POST', '/items/to-fix/answer', { shownAt: new Date(), ids: [id], group: 'check:ebay:category:63862', value: '260024', name })).toEqual({ items: 1 });
    expect((await on(id)).details).toMatchObject({ categoryId: '260024', categoryName: name });

    // One that only another item was offered has a name too. Anything else is no category.
    await t.db.updateTable('item_marketplace').set({ details: null }).execute();
    const other = await add(undefined, { title: 'Peacoat', sku: null });
    mock.on((r) => r.url.pathname.endsWith('/get_category_suggestions'), () => json({ categorySuggestions: [{ category: { categoryId: '2', categoryName: 'Blazers' } }, { category: { categoryId: '63862', categoryName: 'Coats' } }] }));
    await s.answering.run();
    const answer = (value: string) => ({ method: 'POST' as const, url: '/api/items/to-fix/answer', headers, payload: { shownAt: new Date(), ids: [id, other], group: 'check:ebay:category:63862', value } });
    const refused = await app.inject(answer('baby'));
    expect([refused.statusCode, refused.json().message]).toEqual([409, 'Choose a category from the list']);
    expect((await app.inject(answer('2'))).json()).toEqual({ items: 2 });
    for (const i of [id, other]) expect((await on(i)).details).toMatchObject({ categoryId: '2', categoryName: 'Blazers' });
  });

  it('lets a corrected item go before what the AI found', async () => {
    await connectAi(() => ({ answers: [], weightOz: null }));
    const form = await call('POST', '/marketplaces/ebay/prepare', {
      title: 'Wool Coat Women', brand: 'Patagonia', details: { categoryId: '63862', aspects: { Brand: ['Unbranded'], 'Size Type': ['Plus'] }, suggested: ['Brand', 'Size Type'], check: ['Brand', 'Size Type'], aiFilled: true },
    });
    expect(form.details).toMatchObject({ aspects: { Brand: ['Patagonia'] }, suggested: ['Size Type'], check: ['Size Type'] });
  });

  it('does not take any number in the text for a size', async () => {
    let size = 'L';
    await connectAi(() => ({ answers: [{ field: 'Size', values: [size], from: 'photo' }, { field: 'Size Type', values: ['Regular'], from: 'photo' }], weightOz: null }));
    const ask = (description: string) => call('POST', '/marketplaces/ebay/fill', { title: 'Wool Coat Women', brand: 'Patagonia', description, condition: 'Used' });
    const isGuess = async (text: string) => { const d = (await ask(text)).details; return !d.aspects.Size || !!d.check?.includes('Size'); };
    expect(await isGuess('Fits in an L shaped box')).toBe(true);
    expect(await isGuess('Lovely, size L')).toBe(false);
    size = 'XL';
    expect(await isGuess('Sweater vest, size XL')).toBe(false);
    expect(await isGuess('Sweater vest')).toBe(true);
  });

  it('suggests "Unbranded" for a thing without a brand, and keeps what a person chose', async () => {
    await connectAi(() => ({ answers: [{ field: 'Size Type', values: ['Plus'], from: 'photo' }, { field: 'Color', values: ['Gray'], from: 'photo' }], weightOz: 500 }));
    const form = await call('POST', '/marketplaces/ebay/fill', {
      title: 'Wool Coat Women', size: 'M', condition: 'Used', details: { categoryId: '63862', weightOz: 20, aspects: { 'Size Type': ['Regular'], Color: [] } },
    });
    // It may have one that can't be seen, so a person has to look.
    expect(form).toMatchObject({ details: { check: ['Brand'], weightOz: 20, aspects: { Brand: ['Unbranded'], 'Size Type': ['Regular'] }, suggested: ['Brand'] } });
    expect(form.details.aspects).not.toHaveProperty('Color');
  });

  it('picks the category that fits, not the first one for the words in the title', async () => {
    mock.on((r) => r.url.pathname.endsWith('/get_category_suggestions'), () =>
      json({ categorySuggestions: [{ category: { categoryId: '1', categoryName: 'Posters' } }, { category: { categoryId: '63862', categoryName: 'Coats' } }] }),
    );
    await connectAi(({ text }) => (text.includes('Categories:') ? { id: '63862' } : { answers: [], weightOz: null }));
    const form = await call('POST', '/marketplaces/ebay/fill', { title: 'Coat' });
    expect(form.details).toMatchObject({ categoryId: '63862', categoryName: 'Coats', suggested: expect.arrayContaining(['category']) });
  });

  it('lets a category stand when its own pick is also the first idea of eBay', async () => {
    const ideas = (...ids: string[]) =>
      mock.on((r) => r.url.pathname.endsWith('/get_category_suggestions'), () => json({ categorySuggestions: ids.map((id) => ({ category: { categoryId: id, categoryName: `C${id}` } })) }));
    await connectAi(({ text }) => (text.includes('Categories:') ? { id: '63862' } : { answers: [{ field: 'Size Type', values: ['Plus'], from: 'text' }], weightOz: null }));
    const facts = { title: 'Coat Plus', description: '', brand: null, size: null, condition: 'Good', category: null };
    const check = async () => {
      const catalog = s.ebay!.catalog;
      return (await keepable(await s.ebay!.filler.fill(facts, {}, []), facts, catalog)).details.check ?? [];
    };
    ideas('63862', '1');
    expect(await check()).not.toContain('category');
    expect(await check()).not.toContain('Size Type');
    ideas('1', '63862');
    expect(await check()).toContain('category');
  });

  it('goes on without the AI when it is off, and says so to someone who asks for it', async () => {
    await connectAi(() => new Response('no', { status: 500 }));
    const id = await add(FULL);
    await round();
    expect((await on(id)).state).toBe('listed');
    // One that needs it waits for it, before anyone is asked.
    await t.db.deleteFrom('job').execute();
    const other = await add(undefined, { sku: null });
    await round();
    expect(await on(other)).toMatchObject({ state: 'waiting', waitsFor: 'retry' });
    // A wrong key doesn't pass, so that item goes to a person and the next one gets its turn.
    await t.db.deleteFrom('job').execute();
    await t.db.updateTable('item_marketplace').set({ post_error: null }).execute();
    mock.on((r) => r.url.host === 'ai.test' && r.method === 'POST', () => new Response('no', { status: 401 }));
    await round();
    expect(await on(other)).toMatchObject({ state: 'failed', needsDetails: true });
    const res = await app.inject({ method: 'POST', url: '/api/marketplaces/ebay/fill', headers, payload: { title: 'Coat' } });
    expect(res.statusCode).toBe(424);
  });

  it("takes the marketplace's own words for color and material", async () => {
    const id = await add(FULL, { title: 'Coat for Women' });
    const fb = await t.db.insertInto('marketplace_account').values({ marketplace: 'facebook', label: 'F', status: 'connected' }).returning('id').executeTakeFirstOrThrow();
    await t.db.insertInto('listing').values({ item_id: id, account_id: fb.id, marketplace: 'facebook', external_id: 'f1', status: 'active', title: 'Coat', link_state: 'linked', data: JSON.stringify({ extra: { attributes: { Color: 'gray' } } }) } as never).execute();
    const form = await call('POST', '/marketplaces/ebay/prepare', { itemId: id, title: 'Coat for Women' });
    expect(form.details.aspects).toMatchObject({ Color: ['Gray'] });
  });
});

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

  it('leaves out photos that eBay finds too small, and waits when there is no other', async () => {
    const id = await add(FULL);
    await t.db.insertInto('photo').values({ item_id: id, position: 1, storage_key: 'items/x/2.jpg', long_side: 261, issues: [] }).execute();
    const account = await t.db.selectFrom('marketplace_account').selectAll().executeTakeFirstOrThrow();
    expect((await s.posting.payload(account, id))!.photoIds).toHaveLength(1);
    await t.db.updateTable('photo').set({ long_side: 261 }).execute();
    await round();
    expect(sent()).toHaveLength(0);
    expect(await on(id)).toMatchObject({ state: 'needs_photo' });
    const res = await app.inject({ method: 'GET', url: '/api/items/to-fix', headers });
    expect(res.json().items[0].fixes).toMatchObject([{ kind: 'photo', message: expect.stringContaining('500 pixels') }]);
  });

  it('says what eBay still needs, and lists nothing', async () => {
    const id = await add(undefined, { condition: null });
    await round();
    expect(sent()).toHaveLength(0);
    expect(mock.calls.some((c) => c.url.pathname.includes('create_image'))).toBe(false);
    expect(await on(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('eBay needs a condition and Size Type') });
    // The item is what has to change, so it isn't offered to try again as it is.
    const res = await app.inject({ method: 'GET', url: '/api/items/to-fix', headers });
    expect(res.json()).toMatchObject({ failed: 0, items: [{ id, fixes: [{ kind: 'item', needsDetails: true }] }] });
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

  it("shows what eBay finds missing", async () => {
    mock.trading('AddFixedPriceItem', () => tradingError('AddFixedPriceItem', '21919303', 'The item specific Fabric Type is missing.'));
    const id = await add(FULL);
    await round();
    expect(await on(id)).toMatchObject({ state: 'failed', error: 'eBay needs Fabric Type', needsDetails: true });
    // It isn't in the category's list, but the form has it now.
    const form = await call('POST', '/marketplaces/ebay/prepare', { itemId: id, title: 'Coat', details: (await on(id)).details });
    expect(form.aspects).toContainEqual(expect.objectContaining({ name: 'Fabric Type', required: true }));
    expect(form.missing).toContain('Fabric Type');
  });

  it('says what to do when the seller account is not finished, and holds the rest back', async () => {
    const words = "Before you can list this item we need some additional information to create a seller's account.";
    const page = 'https://register.ebay.com/seller-reg?client=API';
    mock.trading('AddFixedPriceItem', () => tradingError('AddFixedPriceItem', '640', words).replace('</Errors>', `<ErrorParameters ParamID="4"><Value>${page}</Value></ErrorParameters></Errors>`));
    const id = await add(FULL);
    await round();
    expect(await on(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('Finish your seller sign-up'), accountUrl: page });
    const res = await app.inject({ method: 'GET', url: '/api/items/to-fix', headers });
    expect(res.json()).toMatchObject({ failed: 1, items: [{ fixes: [{ kind: 'failed', accountUrl: expect.any(String) }] }] });
    // It would be the same for every other item.
    const other = await add(FULL, { sku: null });
    await round();
    expect(sent()).toHaveLength(1);
    expect(await on(other)).toMatchObject({ state: 'waiting', waitsFor: 'check' });
    // The refused try doesn't use up a turn.
    await call('POST', '/items/to-fix/retry');
    await round();
    expect(sent()).toHaveLength(2);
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
});
