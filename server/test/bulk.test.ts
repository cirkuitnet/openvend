import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { hashToken } from '../src/lib/crypto.js';
import { facebookDescriptor } from '../src/marketplaces/facebook/descriptor.js';
import { FetchMock, createTestDb, seedEbayAccount, seedFacebookAccount, testApp, testServices } from './helpers.js';

let t: Awaited<ReturnType<typeof createTestDb>>;
let s: Services;
let app: FastifyInstance;
let ebay: string;
let facebook: string;

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  s.registry.registerServerAdapter({
    descriptor: {
      id: 'ebay',
      name: 'eBay',
      displayName: 'eBay',
      executor: 'server',
      jobTypes: ['import_listings', 'delist', 'post_listing'],
      salesPollMinutes: 0,
      importPollMinutes: 0,
      renew: null,
      auth: 'oauth',
      text: { titleMax: 80, advice: '' },
    },
    context: async () => null,
    postListing: async () => ({ externalId: '1' }),
  });
  s.registry.registerWorkerMarketplace({ ...facebookDescriptor, jobTypes: ['import_listings', 'delist', 'post_listing'] });
  ({ app } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + 3600_000) }).execute();
  await t.db
    .insertInto('worker')
    .values({ name: 'w', kind: 'browser', token_hash: hashToken('ovw_worker'), capabilities: JSON.stringify([{ marketplace: 'facebook', jobTypes: ['post_listing', 'delist'] }]) })
    .execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'job', 'listing', 'photo', 'item', 'tag', 'marketplace_account'] as const) await t.db.deleteFrom(table).execute();
  ebay = (await seedEbayAccount(s)).id;
  facebook = (await seedFacebookAccount(s)).id;
  await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date(), last_import_at: new Date() }).execute();
  for (const id of [ebay, facebook]) await call('PATCH', `/accounts/${id}`, { settings: { listItems: true } });
});

const request = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
  app.inject({ method, url: `/api${path}`, headers: { authorization: 'Bearer ovs_user' }, ...(payload ? { payload } : {}) });
const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) => {
  const res = await request(method, path, payload);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const bulk = (what: string, selection: object, more: object = {}) => call('POST', `/items/bulk/${what}`, { selection, ...more });
const on = async (itemId: string, accountId: string) =>
  (await call('GET', `/items/${itemId}`)).marketplaces.find((m: { accountId: string }) => m.accountId === accountId);

async function add(title: string, fields: object = {}): Promise<string> {
  const off = [ebay, facebook].map((accountId) => ({ accountId, enabled: false }));
  const { id } = await call('POST', '/items', { title, description: 'Fine.', priceCents: 2000, condition: 'Good', marketplaces: off, ...fields });
  await t.db.insertInto('photo').values({ item_id: id, storage_key: `${id}/1`, issues: [] }).execute();
  return id;
}
const live = (itemId: string, account: string, status: 'active' | 'ended' = 'active') =>
  t.db
    .insertInto('listing')
    .values({ item_id: itemId, account_id: account, marketplace: account === ebay ? 'ebay' : 'facebook', external_id: `${itemId}-${account}`, title: 'x', status, link_state: 'linked' })
    .execute();

describe('a selection', () => {
  it('is the ticked items, or all that a search finds, minus some', async () => {
    const hat = await add('Red hat', { tags: ['Shelf 3'] });
    const coat = await add('Red coat', { tags: ['Shelf 3', 'Winter'] });
    await add('Mug');
    const draft = await add('Red draft', { status: 'draft' });
    const count = async (selection: object) => (await bulk('summary', selection)).items;
    expect(await count({ ids: [hat, '00000000-0000-0000-0000-000000000000'] })).toBe(1);
    expect(await count({ query: {} })).toBe(4);
    expect(await count({ query: { q: 'red' } })).toBe(3);
    expect(await count({ query: { q: 'red', status: 'active' }, except: [hat] })).toBe(1);
    expect(await count({ query: { tag: 'shelf 3' } })).toBe(2);
    // The list falls back to words spelled alike, and "Select all" means what is on screen.
    const alike = await call('GET', '/items?q=redd');
    expect(alike).toMatchObject({ similar: true });
    expect(await count({ query: { q: 'redd' }, similar: true })).toBe(alike.total);
    // Nobody saw those when the search still had exact matches, or the other way round.
    expect(await count({ query: { q: 'redd' } })).toBe(0);
    expect(await count({ query: { q: 'red' }, similar: true })).toBe(0);
    expect((await request('POST', '/items/bulk/summary', { selection: {} })).statusCode).toBe(400);
    expect((await request('POST', '/items/bulk/summary', { selection: { ids: [], query: {} } })).statusCode).toBe(400);

    expect((await bulk('summary', { ids: [hat, coat, draft] })).tags).toEqual([
      { name: 'Shelf 3', items: 2 },
      { name: 'Winter', items: 1 },
    ]);
  });
});

describe('List', () => {
  it('says what each marketplace would get, and does just that', async () => {
    const [fresh, up, ended, draft, bare] = [await add('Fresh'), await add('Up'), await add('Ended'), await add('Draft', { status: 'draft' }), await add('No condition', { condition: null })];
    await live(up, facebook);
    await live(ended, ebay, 'ended');
    const selection = { ids: [fresh, up, ended, draft, bare] };
    const { accounts } = await bulk('summary', selection);
    expect(accounts).toMatchObject([
      { accountId: ebay, canList: true, hold: 'none', toList: 3, alreadyUp: 0, endedBefore: 1, notForSale: 1, mayBeUp: 0 },
      { accountId: facebook, canList: true, hold: 'none', toList: 3, alreadyUp: 1, endedBefore: 0, notForSale: 1, mayBeUp: 0 },
    ]);

    // eBay's questions depend on the category, so those are known only once the item was looked at.
    expect(accounts).toMatchObject([
      { ready: 0, toFix: 0, toReview: 0, unchecked: 3 },
      { ready: 2, toFix: 1, toReview: 0, unchecked: 0 },
    ]);

    expect(await bulk('list', selection, { accountIds: [facebook] })).toEqual({ listings: 2, toFix: 1, skipped: 2 });
    expect((await on(fresh, facebook)).state).toBe('waiting');
    expect((await on(bare, facebook)).state).toBe('needs_details');
    // The one that wasn't ticked, and what was left out, stay as they were.
    expect((await on(fresh, ebay)).state).toBe('off');
    expect((await on(draft, facebook)).enabled).toBe(false);
    // In line, not at once: that is what "List now" is for.
    expect(await t.db.selectFrom('item_marketplace').select('item_id').where('asked_at', 'is not', null).execute()).toEqual([]);
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'post_listing').execute()).toEqual([]);
  });

  it('holds items without a description until someone writes one, or switches them on by hand', async () => {
    const [bare, other, byHand] = [await add('Mug', { description: '' }), await add('Cup', { description: '' }), await add('Pot', { description: '' })];
    const choose = (id: string, enabled: boolean) => call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: facebook, enabled }] });
    await choose(byHand, true);
    expect((await bulk('summary', { query: {} })).accounts[1]).toMatchObject({ ready: 1, toFix: 2 });
    await bulk('list', { query: {} }, { accountIds: [facebook] });
    const state = async (id: string) => (await on(id, facebook)).state;
    expect(await state(bare)).toBe('needs_description');
    // Someone had switched that one on already.
    expect(await state(byHand)).toBe('waiting');
    const fixes = (await call('GET', '/items/to-fix')).items;
    expect(fixes.map((i: { id: string; fixes: { kind: string }[] }) => [i.id, i.fixes.map((f) => f.kind)]).sort()).toEqual([[bare, ['description']], [other, ['description']]].sort());

    // Saving the item for another reason doesn't let it through.
    await choose(bare, true);
    expect(await state(bare)).toBe('needs_description');
    await call('PATCH', `/items/${bare}`, { description: 'Blue.' });
    expect(await state(bare)).toBe('waiting');
    await choose(other, false);
    await choose(other, true);
    expect(await state(other)).toBe('waiting');
  });

  it('keeps the price and title someone chose there', async () => {
    const id = await add('Hat', { marketplaces: [{ accountId: facebook, enabled: false, priceCents: 1500, title: 'Hat for you' }] });
    await bulk('list', { ids: [id] }, { accountIds: [facebook] });
    expect(await on(id, facebook)).toMatchObject({ state: 'waiting', ownPriceCents: 1500, ownTitle: 'Hat for you' });
  });

  it('tries again what failed, but never what may be up', async () => {
    const [plain, half] = [await add('Plain'), await add('Half way')];
    for (const [item, acted] of [[plain, false], [half, true]] as const) {
      await t.db.updateTable('item_marketplace').set({ enabled: true, post_error: 'Lost the page' }).where('item_id', '=', item).where('account_id', '=', facebook).execute();
      await t.db
        .insertInto('job')
        .values({ type: 'post_listing', executor: 'worker', marketplace: 'facebook', account_id: facebook, item_id: item, status: 'failed', payload: '{}', error: JSON.stringify({ code: 'error', message: 'Lost the page', acted }) })
        .execute();
    }
    const selection = { query: {} };
    expect((await bulk('summary', selection)).accounts[1]).toMatchObject({ toList: 1, mayBeUp: 1, inLine: 1, hold: 'check' });
    await bulk('list', selection, { accountIds: [facebook] });
    expect((await on(plain, facebook)).state).toBe('waiting');
    expect(await on(half, facebook)).toMatchObject({ state: 'failed', mayBeUp: true });
    // Nor does taking it down settle anything.
    await bulk('take-down', selection);
    expect((await on(half, facebook)).state).toBe('failed');
  });

  it('counts what a failed one still lacks, and leaves what was turned down', async () => {
    const [bare, refused] = [await add('Bare', { condition: null }), await add('Refused')];
    for (const [item, code] of [[bare, 'error'], [refused, 'unsupported']] as const) {
      await t.db.updateTable('item_marketplace').set({ post_error: 'No' }).where('item_id', '=', item).where('account_id', '=', facebook).execute();
      await t.db.insertInto('job').values({ type: 'post_listing', executor: 'worker', marketplace: 'facebook', account_id: facebook, item_id: item, status: 'failed', payload: '{}', error: JSON.stringify({ code, message: 'No', acted: false }) }).execute();
    }
    expect((await bulk('summary', { query: {} })).accounts[1]).toMatchObject({ toList: 2, ready: 0, toFix: 2 });
    expect(await bulk('list', { query: {} }, { accountIds: [facebook] })).toEqual({ listings: 0, toFix: 2, skipped: 0 });
    expect([(await on(bare, facebook)).state, (await on(refused, facebook)).state]).toEqual(['needs_details', 'failed']);
  });

  it('does nothing where listing is off or the account is not connected', async () => {
    const id = await add('Hat');
    await call('PATCH', `/accounts/${ebay}`, { settings: { listItems: false } });
    await t.db.updateTable('marketplace_account').set({ status: 'needs_auth' }).where('id', '=', facebook).execute();
    expect((await bulk('summary', { ids: [id] })).accounts).toMatchObject([{ hold: 'off' }, { canList: false }]);
    expect(await bulk('list', { ids: [id] }, { accountIds: [ebay, facebook] })).toEqual({ listings: 0, toFix: 0, skipped: 2 });
    expect((await on(id, ebay)).enabled).toBe(false);
  });
});

describe('Take down', () => {
  it('ends what it can, calls off what is in line, and counts what stays', async () => {
    const [both, waiting, sold] = [await add('Both'), await add('Waiting'), await add('Sold')];
    await live(both, ebay);
    await live(both, facebook);
    await bulk('list', { ids: [waiting] }, { accountIds: [ebay, facebook] });
    await t.db.updateTable('item').set({ status: 'sold', quantity: 0 }).where('id', '=', sold).execute();
    const selection = { query: {} };
    expect((await bulk('summary', selection)).accounts).toMatchObject([
      { toTakeDown: 1, staysUp: 0, inLine: 1 },
      { toTakeDown: 0, staysUp: 1, inLine: 1 },
    ]);
    expect(await bulk('take-down', selection)).toEqual({ listings: 1, calledOff: 2, skipped: 1 });
    const jobs = await t.db.selectFrom('job').select(['type', 'account_id', 'item_id']).execute();
    expect(jobs).toEqual([{ type: 'delist', account_id: ebay, item_id: both }]);
    expect((await on(waiting, ebay)).state).toBe('off');
    // No pile of alerts to do the rest by hand.
    expect(await t.db.selectFrom('alert').select('id').execute()).toEqual([]);
    // A second time there is nothing left to do.
    expect(await bulk('take-down', selection)).toEqual({ listings: 0, calledOff: 0, skipped: 1 });
  });
});

describe('Tags', () => {
  it('adds and removes, and keeps the others', async () => {
    const [a, b] = [await add('A', { tags: ['Keep', 'Old'] }), await add('B', { tags: ['old'] })];
    expect(await bulk('tags', { ids: [a, b] }, { add: ['New', 'keep'], remove: ['OLD', 'Never used'] })).toEqual({ items: 2 });
    for (const id of [a, b]) expect((await call('GET', `/items/${id}`)).tags).toEqual(['Keep', 'New']);
    expect((await call('GET', '/tags')).map((x: { name: string }) => x.name)).not.toContain('Never used');
  });
});

describe('To fix', () => {
  const toFix = (query = '') => call('GET', `/items/to-fix${query}`);

  it('lists what is missing, once for all marketplaces, and forgets it when it is filled in', async () => {
    const id = await add('Hat', { priceCents: null });
    const other = await add('Scarf', { condition: null, tags: ['Shelf 3'] });
    await add('Fine');
    await bulk('list', { query: {} }, { accountIds: [ebay, facebook] });
    await t.db.deleteFrom('photo').where('item_id', '=', other).execute();
    expect((await call('GET', '/stats')).itemsToFix).toBe(2);
    const page = await toFix('?sort=oldest');
    expect(page).toMatchObject({ total: 2, failed: 0 });
    expect(page.items.map((i: { title: string; fixes: { kind: string; accounts: object[] }[] }) => [i.title, i.fixes.map((f) => [f.kind, f.accounts.length])])).toEqual([
      ['Hat', [['price', 2]]],
      ['Scarf', [['photo', 2]]],
    ]);
    expect((await toFix('?tag=shelf%203')).total).toBe(1);
    expect((await toFix('?q=hat')).items).toMatchObject([{ id }]);

    await call('PATCH', `/items/${id}`, { priceCents: 900 });
    expect((await on(id, ebay)).state).toBe('waiting');
    // One thing at a time: with a photo, the next question comes up.
    await t.db.insertInto('photo').values({ item_id: other, storage_key: 'x', issues: [] }).execute();
    expect((await toFix()).items).toMatchObject([
      { id: other, fixes: [{ kind: 'field', accounts: [{ accountId: facebook }], fields: [{ id: 'condition' }] }] },
    ]);
    await call('PATCH', `/items/${other}`, { condition: 'Good' });
    expect((await call('GET', '/stats')).itemsToFix).toBe(0);
  });

  it('leaves out marketplaces where listing is off', async () => {
    const id = await add('Hat', { priceCents: null });
    await bulk('list', { ids: [id] }, { accountIds: [ebay] });
    expect((await toFix()).total).toBe(1);
    await call('PATCH', `/accounts/${ebay}`, { settings: { listItems: false } });
    expect((await toFix()).total).toBe(0);
  });

  it('keeps an own price when only something else is sent', async () => {
    const id = await add('Hat', { marketplaces: [{ accountId: facebook, enabled: true, priceCents: 1500 }] });
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: facebook, enabled: true, title: 'Shorter' }] });
    expect(await on(id, facebook)).toMatchObject({ ownPriceCents: 1500, ownTitle: 'Shorter' });
  });
});
