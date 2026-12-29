import { access } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { checkPhoto, samePicture } from '../src/inventory/photo-check.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, picture, seedEbayAccount, seedFacebookAccount, testApp, testServices } from './helpers.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
const headers = { authorization: 'Bearer ovs_user' };

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  ({ app } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + 3600_000) }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'job', 'listing', 'photo', 'item', 'marketplace_account'] as const) await t.db.deleteFrom(table).execute();
});

const call = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
  app.inject({ method, url: `/api${path}`, headers, ...(payload ? { payload } : {}) });
async function upload(path: string, body: Buffer) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(body)], { type: 'image/jpeg' }), 'a.jpg');
  const req = new Request('http://x/', { method: 'POST', body: form });
  const res = await app.inject({
    method: 'POST',
    url: `/api${path}`,
    headers: { ...headers, 'content-type': req.headers.get('content-type')! },
    payload: Buffer.from(await req.arrayBuffer()),
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}
async function add(title: string, fields: object = {}, cover?: Buffer): Promise<string> {
  const { id } = (await call('POST', '/items', { title, ...fields })).json();
  if (cover) await upload(`/items/${id}/photos`, cover);
  return id;
}
const pairs = async () =>
  (await call('GET', '/duplicates')).json().pairs.map((p: { reasons: string[]; items: { id: string }[] }) => ({
    reasons: p.reasons,
    ids: p.items.map((i) => i.id).sort(),
  }));
const item = async (id: string) => (await call('GET', `/items/${id}`)).json();

describe('photo check', () => {
  it('tells clothes on the same hanger apart', async () => {
    const shot = (garment: string) =>
      sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200"><rect width="900" height="1200" fill="#ddd8d0"/><path d="M460 40 L230 180 L650 160 Z" fill="none" stroke="#555" stroke-width="12"/>${garment}</svg>`)).jpeg().toBuffer();
    const print = async (x: Buffer) => (await checkPhoto(x)).fingerprint!;
    const dress = await shot('<path d="M330 180 L570 165 L615 520 L740 1010 L170 1060 L300 480 Z" fill="#222"/>');
    const pants = await shot('<path d="M300 180 L600 165 L655 1080 L480 1110 L455 450 L410 1100 L250 1090 Z" fill="#53402f"/>');
    const again = await sharp(dress).resize(500).jpeg({ quality: 60 }).toBuffer();
    expect(samePicture(await print(dress), await print(pants))).toBe(false);
    expect(samePicture(await print(dress), await print(again))).toBe(true);
    const cropped = await sharp(dress).extract({ left: 10, top: 12, width: 880, height: 1176 }).jpeg().toBuffer();
    expect(samePicture(await print(dress), await print(cropped))).toBe(true);
  });

  it('tells dark and blurry photos from good ones', async () => {
    const good = await picture(1);
    expect((await checkPhoto(good)).issues).toEqual([]);
    expect((await checkPhoto(await sharp(good).blur(8).jpeg().toBuffer())).issues).toEqual(['blurry']);
    expect((await checkPhoto(await sharp(good).linear(0.25).jpeg().toBuffer())).issues).toContain('dark');
  });

  it('accepts a sharp item in front of a blurred background', async () => {
    const sharpPart = await sharp(await picture(1)).extract({ left: 250, top: 150, width: 300, height: 300 }).toBuffer();
    const photo = await sharp(await sharp(await picture(1)).blur(12).toBuffer()).composite([{ input: sharpPart }]).jpeg().toBuffer();
    expect((await checkPhoto(photo)).issues).toEqual([]);
  });

  it('recognises a picture that was resized and saved again', async () => {
    const [a, b] = [await picture(1), await picture(2)];
    const again = await sharp(a).resize(320).jpeg({ quality: 55 }).toBuffer();
    const print = async (x: Buffer) => (await checkPhoto(x)).fingerprint!;
    expect(samePicture(await print(a), await print(again))).toBe(true);
    expect(samePicture(await print(a), await print(b))).toBe(false);
  });

  it('finds nothing in a plain picture or an unreadable file', async () => {
    const plain = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#eeeeee' } }).jpeg().toBuffer();
    expect(await checkPhoto(plain)).toEqual({ issues: [], fingerprint: null, long_side: 300 });
    expect(await checkPhoto(Buffer.from('not a photo'))).toEqual({ issues: [], fingerprint: null, long_side: null });
  });

  it('is kept with the photo, and can be filtered by', async () => {
    const id = await add('Lamp', {}, await sharp(await picture(1)).blur(8).jpeg().toBuffer());
    await add('Vase', {}, await picture(2));
    expect((await item(id)).photos[0].issues).toEqual(['blurry']);
    const found = (await call('GET', '/items?missing=better_photos')).json();
    expect(found.items.map((i: { title: string }) => i.title)).toEqual(['Lamp']);
  });

  it('catches up on photos stored before', async () => {
    const id = await add('Lamp', {}, await sharp(await picture(1)).blur(8).jpeg().toBuffer());
    await t.db.updateTable('photo').set({ issues: null, fingerprint: null }).execute();
    await s.photos.checkStored();
    expect((await item(id)).photos[0].issues).toEqual(['blurry']);
  });

  it('checks a new photo without saving it, and names items with the same cover', async () => {
    const id = await add('Brass lamp', { priceCents: 2500 }, await picture(1));
    const out = await upload('/photos/check', await sharp(await picture(1)).resize(400).jpeg().toBuffer());
    expect(out).toMatchObject({ issues: [], sameCover: [{ id, title: 'Brass lamp', priceCents: 2500, listedOn: [] }] });
    expect((await upload('/photos/check', await picture(3))).sameCover).toEqual([]);
    expect(await t.db.selectFrom('photo').select('id').execute()).toHaveLength(1);
  });
});

describe('duplicates', () => {
  it('finds the same cover photo, and the same title, size and price', async () => {
    const a = await add('Brass lamp', { priceCents: 2500 }, await picture(1));
    const b = await add('Old table light', { priceCents: 3000 }, await sharp(await picture(1)).resize(500).jpeg().toBuffer());
    const c = await add('Pendleton Wool Shirt Jacket', { priceCents: 4000, size: 'M' });
    const d = await add('pendleton shirt-jacket, wool', { priceCents: 4000, size: 'm' });
    await add('Pendleton Wool Shirt Jacket', { priceCents: 4000, size: 'L' });
    await add('Pendleton Wool Shirt Jacket', { priceCents: 4500, size: 'M' });
    await add('Vase', {}, await picture(2));
    expect(await pairs()).toEqual(
      expect.arrayContaining([
        { reasons: ['photo'], ids: [a, b].sort() },
        { reasons: ['title'], ids: [c, d].sort() },
      ]),
    );
    expect(await pairs()).toHaveLength(2);
  });

  it('leaves out sold items, other sizes with the same photo, and pictures used many times', async () => {
    const stock = await picture(1);
    for (let n = 0; n < 5; n++) await add(`Shirt ${n}`, {}, stock);
    await add('Dress', { size: 'S' }, await picture(2));
    await add('Dress', { size: 'M' }, await picture(2));
    await add('Lamp', {}, await picture(3));
    await add('Lamp', { status: 'sold' }, await picture(3));
    expect(await pairs()).toEqual([]);
  });

  it('does not ask again about different items', async () => {
    const a = await add('Brass lamp', {}, await picture(1));
    const b = await add('Brass lamp', {}, await picture(1));
    expect(await pairs()).toHaveLength(1);
    expect((await call('POST', '/duplicates/dismiss', { itemId: b, otherId: a })).statusCode).toBe(200);
    expect((await call('POST', '/duplicates/dismiss', { itemId: a, otherId: b })).statusCode).toBe(200);
    expect(await pairs()).toEqual([]);
    expect((await call('POST', '/duplicates/dismiss', { itemId: a, otherId: a })).statusCode).toBe(409);
  });
});

describe('merging', () => {
  const listing = (accountId: string, marketplace: string, itemId: string | null, externalId: string, more: object = {}) =>
    t.db
      .insertInto('listing')
      .values({ account_id: accountId, marketplace, item_id: itemId, link_state: 'linked', external_id: externalId, status: 'active', title: 'Lamp', ...more })
      .returning('id')
      .executeTakeFirstOrThrow();

  it('keeps one item with everything of both', async () => {
    const ebay = await seedEbayAccount(s);
    const facebook = await seedFacebookAccount(s);
    const keep = await add('Brass lamp', { sku: null, priceCents: 2500, tags: ['lamp'], notes: 'Shelf 3', status: 'draft' }, await picture(1));
    await t.db.updateTable('item').set({ sku: null }).where('id', '=', keep).execute();
    const other = await add(
      'Old lamp',
      {
        sku: 'L-1', priceCents: 9900, description: 'Works.', brand: 'Acme', tags: ['Lamp', 'brass'], notes: 'From Kim', quantity: 2,
        marketplaces: [{ accountId: facebook.id, enabled: true, priceCents: 2800, title: 'Table lamp' }],
      },
      await picture(1),
    );
    await upload(`/items/${other}/photos`, await picture(2));
    await listing(ebay.id, 'ebay', keep, 'E1');
    await listing(facebook.id, 'facebook', other, 'F1');
    const waiting = await listing(ebay.id, 'ebay', null, 'E2', {
      link_state: 'review',
      match_candidates: JSON.stringify([{ itemId: other, score: 0.9, reasons: [] }, { itemId: keep, score: 0.6, reasons: [] }]),
    });
    const spare = await t.db.selectFrom('photo').select('storage_key').where('item_id', '=', other).orderBy('position').executeTakeFirstOrThrow();

    expect((await call('POST', `/items/${keep}/merge`, { otherId: other })).statusCode).toBe(200);

    expect((await call('GET', `/items/${other}`)).statusCode).toBe(404);
    const now = await item(keep);
    expect(now).toMatchObject({
      title: 'Brass lamp', sku: 'L-1', priceCents: 2500, description: 'Works.', brand: 'Acme', notes: 'Shelf 3\n\nFrom Kim', quantity: 2, status: 'active',
    });
    expect(now.tags).toEqual(['brass', 'lamp']);
    expect(now.photos).toHaveLength(2);
    expect(now.listings.map((l: { externalId: string }) => l.externalId).sort()).toEqual(['E1', 'F1']);
    expect(now.marketplaces.find((m: { accountId: string }) => m.accountId === facebook.id)).toMatchObject({ ownPriceCents: 2800, ownTitle: 'Table lamp' });
    await expect(access(s.photos.path(spare.storage_key!))).rejects.toThrow();
    const review = await t.db.selectFrom('listing').select('match_candidates').where('id', '=', waiting.id).executeTakeFirstOrThrow();
    expect(review.match_candidates).toEqual([{ itemId: keep, score: 0.9, reasons: [] }]);

    // Sold once, it comes down everywhere else.
    await t.db.updateTable('item').set({ quantity: 1 }).execute();
    const ebayListing = now.listings.find((l: { externalId: string }) => l.externalId === 'E1');
    expect((await call('POST', `/items/${keep}/sold`, { listingId: ebayListing.id })).json().itemSoldOut).toBe(true);
    const left = await t.db.selectFrom('listing').select('delist_requested_at').where('external_id', '=', 'F1').executeTakeFirstOrThrow();
    expect(left.delist_requested_at).not.toBeNull();
  });

  it('remembers what the other item is not', async () => {
    const [a, b, c] = [await add('A', {}, await picture(1)), await add('B', {}, await picture(1)), await add('C', {}, await picture(1))];
    await call('POST', '/duplicates/dismiss', { itemId: b, otherId: c });
    await call('POST', `/items/${a}/merge`, { otherId: b });
    expect(await pairs()).toEqual([]);
  });

  it('refuses a sold item, the same item and an unknown one', async () => {
    const a = await add('A');
    const sold = await add('B', { status: 'sold' });
    expect((await call('POST', `/items/${a}/merge`, { otherId: sold })).statusCode).toBe(409);
    expect((await call('POST', `/items/${a}/merge`, { otherId: a })).statusCode).toBe(409);
    expect((await call('POST', `/items/${a}/merge`, { otherId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
  });
});
