import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { FetchMock, type TestDb, createTestDb, seedEbayAccount, testApp, testServices } from './helpers.js';
import { hashPassword } from '../src/lib/crypto.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let auth: { authorization: string };
let robin: { authorization: string };

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  ({ app } = await testApp(s));
  const password_hash = await hashPassword('correct horse battery');
  await t.db.insertInto('app_user').values([
    { email: 'sam@example.com', name: 'Sam', password_hash, is_admin: true },
    { email: 'robin@example.com', name: 'Robin', password_hash },
  ]).execute();
  const login = async (email: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'correct horse battery' } });
    return { authorization: `Bearer ${res.json().token}` };
  };
  auth = await login('sam@example.com');
  robin = await login('robin@example.com');

  const rows = await t.db
    .insertInto('item')
    .values([
      { title: 'Pendleton Wool Blanket', brand: 'Pendleton', sku: 'OV-0007', price_cents: 6500, created_at: daysAgo(3), description: 'Red plaid' },
      { title: 'Leather Boots', price_cents: 4000, created_at: daysAgo(2), description: 'Goes with a blanket coat', size: '9' },
      { title: 'Navy Dress for Women', price_cents: 2500, created_at: daysAgo(1), notes: 'garage shelf' },
      { title: 'Mystery Box', price_cents: null, created_at: daysAgo(0), sku: 'ov-012' },
    ])
    .returning(['id', 'title'])
    .execute();
  const account = await seedEbayAccount(s);
  await t.db
    .insertInto('listing')
    .values({
      account_id: account.id, marketplace: 'ebay', item_id: rows[1]!.id, link_state: 'linked',
      external_id: '1', status: 'active', title: 'Boots', listed_at: daysAgo(90),
    })
    .execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

const titles = async (query: Record<string, string>) => {
  const res = await app.inject({ method: 'GET', url: `/api/items?${new URLSearchParams(query)}`, headers: auth });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.total).toBe(body.items.length);
  return body.items.map((i: { title: string }) => i.title.split(' ')[0]);
};

describe('search', () => {
  it('needs every word, anywhere, in any order and form', async () => {
    expect(await titles({ q: 'blanket pendleton' })).toEqual(['Pendleton']);
    expect(await titles({ q: 'boot leather' })).toEqual(['Leather']);
    expect(await titles({ q: 'blankets plaid' })).toEqual(['Pendleton']);
    expect(await titles({ q: 'shelf dress' })).toEqual(['Navy']);
    expect(await titles({ q: 'pendleton boots' })).toEqual([]);
  });

  it('finds a size, with or without the word', async () => {
    expect(await titles({ q: 'boots 9' })).toEqual(['Leather']);
    expect(await titles({ q: 'boots size 9' })).toEqual(['Leather']);
    expect(await titles({ q: 'boots size 8' })).toEqual([]);
  });

  it('puts a match in the title before one in the description', async () => {
    expect(await titles({ q: 'blanket' })).toEqual(['Pendleton', 'Leather']);
  });

  it('finds beginnings, SKUs, alternatives and similar spellings', async () => {
    expect(await titles({ q: 'pend' })).toEqual(['Pendleton']);
    expect(await titles({ q: '0007' })).toEqual(['Pendleton']);
    expect(await titles({ q: 'blue|navy dress|gown' })).toEqual(['Navy']);
    expect(await titles({ q: 'pendelton' })).toEqual(['Pendleton']);
  });

  it('does not insist on filler words, and survives odd input', async () => {
    expect(await titles({ q: 'a dress for the women' })).toEqual(['Navy']);
    for (const q of [`o'brien`, '\\', "':*", '| |', '%', 'a&b|!c', '((']) await titles({ q });
    expect(await titles({ q: '%' })).toEqual([]);
  });
});

describe('filters and order', () => {
  it('filters by price, marketplace, age and what is missing', async () => {
    expect(await titles({ minPriceCents: '3000', maxPriceCents: '5000' })).toEqual(['Leather']);
    expect(await titles({ marketplace: 'ebay' })).toEqual(['Leather']);
    expect(await titles({ marketplace: 'none' })).toEqual(['Mystery', 'Navy', 'Pendleton']);
    // Counts from when it was first listed, not from the import.
    expect(await titles({ minDays: '60' })).toEqual(['Leather']);
    expect(await titles({ maxDays: '2' })).toEqual(['Mystery', 'Navy']);
    expect(await titles({ missing: 'price' })).toEqual(['Mystery']);
    expect(await titles({ missing: 'sku' })).toEqual(['Navy', 'Leather']);
    expect(await titles({ missing: 'description', sort: 'oldest' })).toEqual(['Navy', 'Mystery']);
    expect((await titles({ missing: 'photos' })).length).toBe(4);
  });

  it('finds what sold on a marketplace, not what came down there', async () => {
    const [item] = await t.db.insertInto('item').values({ title: 'Sold Lamp', status: 'sold' }).returning('id').execute();
    await t.db
      .insertInto('sale_event')
      .values({ item_id: item!.id, marketplace: 'facebook', source: 'worker', sold_at: daysAgo(1) })
      .execute();
    expect(await titles({ status: 'sold', marketplace: 'facebook' })).toEqual(['Sold']);
    expect(await titles({ status: 'sold', marketplace: 'ebay' })).toEqual([]);
    await t.db.deleteFrom('sale_event').execute();
    await t.db.deleteFrom('item').where('id', '=', item!.id).execute();
  });

  it('sorts', async () => {
    expect(await titles({ sort: 'price_low' })).toEqual(['Navy', 'Leather', 'Pendleton', 'Mystery']);
    expect(await titles({ sort: 'price_high' })).toEqual(['Pendleton', 'Leather', 'Navy', 'Mystery']);
    expect(await titles({ sort: 'oldest' })).toEqual(['Leather', 'Pendleton', 'Navy', 'Mystery']);
  });
});

describe('SKUs', () => {
  const add = async (sku: string | null = null) =>
    (await app.inject({ method: 'POST', url: '/api/items', headers: auth, payload: { title: 'New', sku } })).json().sku;
  const set = (payload: object, headers = auth) => app.inject({ method: 'PUT', url: '/api/sku-settings', headers, payload });

  it('counts on from the highest number with the prefix, unless switched off', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/sku-settings', headers: robin })).json()).toEqual({
      prefix: 'OV-', automatic: true, next: 'OV-0013',
    });
    expect((await set({ prefix: 'OV-', automatic: true }, robin)).statusCode).toBe(403);
    expect(await add()).toBe('OV-0013');
    expect(await add('OV-mine')).toBe('OV-mine');
    // Saved at the same moment, they still get different numbers.
    expect((await Promise.all([add(), add(), add(), add()])).sort()).toEqual(['OV-0014', 'OV-0015', 'OV-0016', 'OV-0017']);
  });

  it('starts again for another prefix, also one that looks like a pattern', async () => {
    expect((await set({ prefix: '%_', automatic: true })).json().next).toBe('%_0001');
    await add('B7');
    expect((await set({ prefix: 'B', automatic: true })).json().next).toBe('B0008');
    // A barcode isn't a count.
    await add('B12345678901234567890');
    expect((await set({ prefix: 'B', automatic: false })).json().next).toBe('B0008');
    expect(await add()).toBeNull();
  });
});
