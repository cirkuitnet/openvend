import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { apart, withAnswers } from '../src/inventory/answers.js';
import { isSureCategory, says } from '../src/inventory/proof.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, json, testApp, testServices } from './helpers.js';

const user = { authorization: 'Bearer ovs_user' };
let t: TestDb;
let s: Services;
let app: FastifyInstance;
let net: FetchMock;
let account: string;
let reply: (text: string) => object;
let questions: string[];

beforeAll(async () => {
  t = await createTestDb();
  net = new FetchMock();
  s = await testServices(t.db, net.fetch);
  ({ app } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x', is_admin: true }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + 3600_000_000) }).execute();
  await t.db
    .insertInto('worker')
    .values({ name: 'w', kind: 'browser', token_hash: hashToken('ovw_worker') })
    .execute();
  net.on((r) => r.url.host === 'ai.test' && r.method === 'GET', () => json({ object: 'list', data: [{ id: 'm', object: 'model' }] }));
  net.on((r) => r.url.host === 'ai.test' && r.method === 'POST', (r) => {
    const text = JSON.parse(r.body).messages[1].content;
    const said = typeof text === 'string' ? text : text.at(-1).text;
    questions.push(said);
    return json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(reply(said)) } }] });
  });
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['job', 'photo', 'item', 'marketplace_account', 'ai_settings'] as const) await t.db.deleteFrom(table).execute();
  account = (await t.db.insertInto('marketplace_account').values({ marketplace: 'mercari', label: 'Mercari: Robin', status: 'connected', settings: '{}', import_finished_at: new Date() }).returning('id').executeTakeFirstOrThrow()).id;
  await t.db.insertInto('ai_settings').values({ provider: 'custom', base_url: 'http://ai.test/v1', model: 'm', reads_photos: true }).execute();
  await app.inject({ method: 'POST', url: '/api/worker/jobs/claim', headers: { authorization: 'Bearer ovw_worker' }, payload: { capabilities: [{ marketplace: 'mercari', jobTypes: ['post_listing'] }] } });
  s.toFix.forget();
  questions = [];
  reply = (text) => (text.includes('Categories:') ? { id: 'Women > Dresses' } : { answers: [{ field: 'Size', values: ['M'], from: 'photo' }, { field: 'Brand', values: ['Zara'], from: 'guess' }], weightOz: null });
});

async function add(title: string, fields: object = {}, picked = true): Promise<string> {
  const { id } = await t.db.insertInto('item').values({ title, description: 'Worn once or twice.', price_cents: 2000, condition: 'Good', category: 'Clothing & shoes', ...fields }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('photo').values({ item_id: id, storage_key: title, issues: [] }).execute();
  if (picked) await t.db.insertInto('item_marketplace').values({ item_id: id, account_id: account, enabled: true }).execute();
  return id;
}
const call = async (method: 'GET' | 'POST', path: string, payload?: object) => {
  const res = await app.inject({ method, url: `/api${path}`, headers: user, ...(payload ? { payload } : {}) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const groups = async () => Object.fromEntries((await call('GET', '/items/to-fix/groups')).map((g: any) => [g.key, g.items]));

it('keeps what a person chose apart from what the AI said, and puts both together again', () => {
  const ai = { categoryId: 'a', categoryName: 'A', aspects: { Brand: ['X'], Type: ['Coat'] }, suggested: ['category', 'Brand', 'Type'], check: ['Brand'], aiFilled: true };
  expect(withAnswers(null, ai)).toEqual(ai);
  const both = withAnswers({ categoryId: 'a', categoryName: 'A', aspects: { Brand: [] } }, ai);
  expect(both).toMatchObject({ aspects: { Brand: [], Type: ['Coat'] }, suggested: ['Type'] });
  expect(both).not.toHaveProperty('check');
  // Another category asks other questions.
  expect(withAnswers({ categoryId: 'b' }, ai)).toEqual({ categoryId: 'b' });
  expect(apart(both).own).toEqual({ categoryId: 'a', categoryName: 'A', aspects: { Brand: [] } });
  expect(apart(ai)).toMatchObject({ own: { aspects: {} }, ai: { categoryId: 'a', suggested: ai.suggested } });
  expect(apart({ categoryId: 'b' })).toEqual({ own: { categoryId: 'b' }, ai: null });
});

it('takes only what an item plainly says about itself', () => {
  const thing = (title: string, description = '', more: object = {}) => ({ title, description, brand: null, size: null, category: null, ...more });
  const said: [string, string, string, string?][] = [
    ['Brand', 'Nike', 'Nike running shoes'], ['Size', 'XL', 'Blue dress XL'], ['Size', '4', 'Blue dress size 4'], ['Size', 'M', 'Blue dress', 'Lovely, size M'],
    ['Brand', 'Coach', 'Tote', 'Brand: Coach'], ['Material', 'Wool', 'Coat', 'Made of wool'], ['Department', 'Women', "Women's coat"], ['Vintage', 'Yes', 'Vintage coat'],
  ];
  for (const [field, value, title, text] of said) expect(says(thing(title, text), field, value), `${title} ${text}: ${value}`).toBe(true);
  const unsaid: [string, string, string, string?][] = [
    ['Brand', 'Nike', 'Running shoes, not Nike'], ['Brand', 'Coach', 'Tote, similar to Coach'], ['Brand', 'Coach', 'Coach style tote'], ['Brand', 'Apple', 'Phone case for Apple iPhone'],
    ['Brand', 'Nike', 'Shoes', 'Runs smaller than my Nike ones'], ['Material', 'Leather', 'Faux leather bag'], ['Size', 'XL', 'Sweater, fits like XL'], ['Size', '4', 'Dress', 'Model wears size 4'],
    ['Size', '10', 'Jeans', 'Fits size 10'], ['Size', 'Small', 'Dress', 'With a small hole'], ['Size', 'Large', 'Tote with large pockets'], ['Inseam', '32 in', 'Pants', 'Waist 32 in'], ['Vintage', 'Yes', 'Not vintage'],
  ];
  for (const [field, value, title, text] of unsaid) expect(says(thing(title, text), field, value), `${title} ${text}: ${value}`).toBe(false);
  expect(says(thing('Bag', '', { attributes: { Brand: 'Express' } }), 'Brand', 'Express')).toBe(true);

  const sure = (path: string, title: string, category: string | null = null, description = '') => isSureCategory(path, thing(title, description, { category }));
  expect([sure('Women > Dresses', 'Blue dress', "Women's clothing & shoes"), sure('Kids > Girls dresses', "Girls' dress"), sure('Home > Bedding', 'Bedding set'), sure('Handmade > Jewelry', 'Handmade jewelry')]).toEqual([true, true, true, true]);
  const unsure = [
    sure('Women > Dresses', 'Blue dress'), sure('Men > Tops', "Women's top"), sure('Women > Tops', "Top for women and men's"), sure('Kids > Girls coats & jackets', "Boys' coat"), sure('Kids > Girls dresses', 'Dress', null, 'For a baby shower'),
    sure('Kids > Girls other', "Girls' hat"), sure('Books > Other Books', 'Books'), sure('Other > Books', 'Books'), sure('Electronics > Home Audio', 'Bedding set'), sure('Electronics > Home Audio', "Women's home robe"),
    sure('Handmade > Jewelry', "Pandora jewelry"), sure('Vintage & collectibles > Clothing', 'Clothing 2024'),
  ];
  expect(unsure).toEqual(unsure.map(() => false));
  // Another marketplace may have settled what it is, or not.
  const mug = thing('Starbucks tumbler');
  expect([undefined, true, false].map((e) => isSureCategory('Home > Kitchen', mug, e))).toEqual([false, true, false]);
  expect(isSureCategory('Women > Underwear', thing("Women's bodysuit"), false)).toBe(false);
  expect(isSureCategory('Men > Shoes', thing('Sneakers 9c'), true)).toBe(false);
});

describe('a marketplace with a known form', () => {
  it('fills in picked items first, and lets many be settled at once', async () => {
    const later = await add('Third dress', {}, false);
    const [one, two] = [await add('Blue dress'), await add('Red dress')];
    expect(await s.answering.run()).toBe(3);
    expect(questions.at(-1)).toContain('Third dress');
    // One nobody picked has its answers, but isn't anybody's problem.
    expect(await t.db.selectFrom('item_marketplace').select('item_id').where('item_id', '=', later).execute()).toEqual([]);
    expect(await groups()).toEqual({ 'check:mercari:category:Women > Dresses': 2, 'check:size': 2 });
    const page = await call('GET', '/items/to-fix?group=check:size');
    expect(page.items[0].fixes).toEqual(expect.arrayContaining([expect.objectContaining({ group: 'check:size', suggestion: { value: 'M', name: 'M' } })]));

    expect(await call('POST', '/items/to-fix/answer', { shownAt: new Date(), group: 'check:mercari:category:Women > Dresses', ids: [one] })).toEqual({ items: 1 });
    expect(await groups()).toEqual({ 'check:mercari:category:Women > Dresses': 1, 'check:size': 2 });
    await call('POST', '/items/to-fix/answer', { shownAt: new Date(), group: 'check:mercari:category:Women > Dresses', ids: [two], value: 'Women > Skirts' });
    await call('POST', '/items/to-fix/answer', { shownAt: new Date(), group: 'check:size', ids: [one] });
    expect((await t.db.selectFrom('item').select('size').where('id', '=', one).executeTakeFirstOrThrow()).size).toBe('M');
    const choice = (await call('GET', `/items/${one}`)).marketplaces[0];
    expect(choice).toMatchObject({ state: 'waiting', details: { categoryId: 'Women > Dresses' } });
    // The other one's size was about another category.
    expect(await groups()).toEqual({ 'field:size': 1 });
  });

  it('settles only what was shown, and not what the AI said since', async () => {
    const [blue, red] = [await add('Blue dress'), await add('Red dress')];
    await s.answering.run();
    expect(await call('GET', '/items/to-fix/groups?q=blue')).toMatchObject([{ items: 1 }, { items: 1 }]);
    const { shownAt } = await call('GET', '/items/to-fix?q=blue&group=check:size');
    expect(await call('POST', '/items/to-fix/answer', { group: 'check:size', shownAt, ids: [blue] })).toEqual({ items: 1 });
    await t.db.updateTable('item_answers').set({ updated_at: new Date(Date.now() + 1000) }).where('item_id', '=', red).execute();
    expect(await call('POST', '/items/to-fix/answer', { group: 'check:size', shownAt, ids: [blue, red] })).toEqual({ items: 0 });
    const size = async (id: string) => (await t.db.selectFrom('item').select('size').where('id', '=', id).executeTakeFirstOrThrow()).size;
    expect([await size(blue), await size(red)]).toEqual(['M', null]);
  });

  it("settles a size a person gave that isn't one of the marketplace's, and leaves the item's own", async () => {
    s.registry.learn('mercari', { categoryId: 'Women > Dresses', field: 'Size', options: ['S (4-6)', 'M (8-10)'] });
    reply = () => ({ id: null, answers: [], weightOz: null });
    const id = await add('Blue dress', { size: 'Medium-ish' });
    await t.db.updateTable('item_marketplace').set({ details: JSON.stringify({ categoryId: 'Women > Dresses' }) } as never).execute();
    expect(await groups()).toEqual({ 'field:mercari:Size': 1 });
    await call('POST', '/items/to-fix/answer', { shownAt: new Date(), group: 'field:mercari:Size', ids: [id], value: 'M (8-10)' });
    expect(await groups()).toEqual({});
    expect(await call('GET', `/items/${id}`)).toMatchObject({ size: 'Medium-ish', marketplaces: [{ state: 'waiting', details: { aspects: { Size: ['M (8-10)'] } } }] });
    s.registry.learn('mercari', { categoryId: 'Women > Dresses', field: 'Size', options: ['x'] }, new Date(0));
  });

  it('leaves what the item says itself to nobody', async () => {
    reply = (text) =>
      text.includes('Categories:')
        ? { id: text.includes('mug') ? 'Home > Other' : 'Women > Dresses' }
        : { answers: [{ field: 'Size', values: ['XL'], from: 'text' }, { field: 'Brand', values: ['Zara'], from: 'photo' }], weightOz: null };
    const sure = await add("Women's Zara dress, XL");
    const [men, mug] = [await add("Men's Zara robe, XL"), await add('Zara mug, XL')];
    await add('Blue dress XL');
    await s.answering.run();
    expect(await groups()).toEqual({ 'check:mercari:category:Women > Dresses': 2, 'check:mercari:category:Home > Other': 1, 'check:brand': 1 });
    const on = async (id: string) => (await call('GET', `/items/${id}`)).marketplaces[0].state;
    expect([await on(sure), await on(men), await on(mug)]).toEqual(['waiting', 'needs_details', 'needs_details']);
    // It says something else now, and the AI hasn't looked yet.
    await t.db.updateTable('item').set({ title: "Women's Mango dress, XXS" }).where('id', '=', sure).execute();
    expect(await on(sure)).toBe('needs_details');
  });

  it('asks nothing twice, and again once the item says something else', async () => {
    const id = await add('Blue dress');
    await s.answering.run();
    const n = questions.length;
    expect(await s.answering.run()).toBe(0);
    await t.db.updateTable('item').set({ size: 'L' }).where('id', '=', id).execute();
    expect(await s.answering.run()).toBe(0);
    await t.db.updateTable('item').set({ title: 'Blue wool dress' }).where('id', '=', id).execute();
    expect(await s.answering.run()).toBe(1);
    expect(questions.length).toBeGreaterThan(n);
  });

  it('says nothing where the rules and the AI agree, and does nothing when switched off', async () => {
    reply = (text) => (text.includes('Categories:') ? { id: 'Women > Sweaters' } : { answers: [], weightOz: null });
    await add("Women's wool sweater", { category: 'Sweaters', size: 'M' });
    await t.db.updateTable('ai_settings').set({ auto_fill: false }).execute();
    expect(await s.answering.run()).toBe(0);
    await t.db.updateTable('ai_settings').set({ auto_fill: true }).execute();
    expect(await s.answering.run()).toBe(1);
    expect(await groups()).toEqual({});
  });

  it('asks before a paid model goes through many items', async () => {
    await t.db.updateTable('ai_settings').set({ provider: 'openai', base_url: null }).execute();
    for (let i = 0; i < 21; i++) await add(`Dress ${i}`);
    expect(await s.answering.run()).toBe(0);
    expect((await call('GET', '/ai/settings')).settings).toMatchObject({ autoFill: true, fillAsksFor: 21 });
    await t.db.updateTable('ai_settings').set({ fill_agreed: true }).execute();
    expect((await call('GET', '/ai/settings')).settings).not.toHaveProperty('fillAsksFor');
  });
});
