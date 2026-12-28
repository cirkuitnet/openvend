import { access } from 'node:fs/promises';
import type { ExternalListing } from '@openvend/contract';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { measuresDiffer } from '../src/inventory/matcher.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, picture, seedEbayAccount, seedFacebookAccount, testApp, testServices } from './helpers.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let runner: Awaited<ReturnType<typeof testApp>>['runner'];
let ebay: string;
let facebook: string;
/** What the photo host has, by path. */
const hosted = new Map<string, Buffer>();
const headers = { authorization: 'Bearer ovs_user' };

beforeAll(async () => {
  t = await createTestDb();
  const web = new FetchMock().on(
    (r) => r.url.hostname === 'photos.example',
    (r) => {
      const body = hosted.get(r.url.pathname);
      return body ? new Response(new Uint8Array(body), { headers: { 'content-type': 'image/jpeg' } }) : new Response('', { status: 404 });
    },
  );
  s = await testServices(t.db, web.fetch);
  ({ app, runner } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + 3600_000) }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'job', 'listing', 'photo', 'item', 'marketplace_account'] as const) await t.db.deleteFrom(table).execute();
  hosted.clear();
  ebay = (await seedEbayAccount(s)).id;
  facebook = (await seedFacebookAccount(s)).id;
});

const call = async (method: 'GET' | 'POST', path: string, payload?: object, status = 200) => {
  const res = await app.inject({ method, url: `/api${path}`, headers, ...(payload ? { payload } : {}) });
  expect(res.statusCode, res.body).toBe(status);
  return res.headers['content-type']?.toString().includes('json') ? res.json() : res.rawPayload;
};
const smaller = (photo: Buffer) => sharp(photo).resize(420).jpeg({ quality: 60 }).toBuffer();

function ext(externalId: string, title: string, photo?: Buffer, more: Partial<ExternalListing> = {}): ExternalListing {
  if (photo) hosted.set(`/${externalId}`, photo);
  return { externalId, title, status: 'active', price: { amountCents: 6500, currency: 'USD' }, photoUrls: photo ? [`https://photos.example/${externalId}`] : [], ...more };
}
/** Import, then download the photos that belong to it. */
async function bringIn(accountId: string, ...listings: ExternalListing[]) {
  await t.db.transaction().execute((trx) =>
    s.importer.apply(trx, accountId, { listings, complete: false, reachedEnd: false }, { source: 'worker' }),
  );
  for (;;) {
    const job = await s.queue.claim({ executor: 'server', owner: 'test', leaseSeconds: 60, photosWaitFor: [] });
    if (!job) return;
    await runner.execute(job);
  }
}
interface Side { kind: string; id: string; title: string; photoUrl: string | null; listings: { marketplace: string; priceCents: number }[] }
interface Match { from: Side; items: Side[]; reasons: string[]; suggested: boolean }
/** As it is a few seconds after an import. */
const list = async (query = ''): Promise<{ total: number; matches: Match[] }> => {
  s.matches.forget();
  return call('GET', `/matches${query}`);
};
const short = async () => (await list()).matches.map((m) => [m.from.title, m.items[0]?.title ?? null, m.reasons.join('+'), m.suggested]);
const choice = (m: Match) => ({ from: { kind: m.from.kind, id: m.from.id }, itemId: m.items[0]!.id });
const listing = (externalId: string) => t.db.selectFrom('listing').selectAll().where('external_id', '=', externalId).executeTakeFirstOrThrow();
const items = () => t.db.selectFrom('item').selectAll().orderBy('title').execute();
const exists = (path: string) => access(path).then(() => true, () => false);

it('tells other sizes, years and models apart by their titles', () => {
  for (const [a, b, differ] of [
    ["Women's rain jacket, size M", 'Womens rain jacket M', false],
    ["Women's rain jacket", "Women's rain jacket, size S", false],
    ['Nike shirt M', 'Nike shirt L', true],
    ['Nike shirt medium', 'Nike shirt M', false],
    ['Nike shirt XL', 'Nike shirt 2XL', true],
    ["Levi's 501 32x30", 'Levis 501 W33', true],
    ['Lego 75192 set', 'Lego 75192, 7541 pieces', false],
    ['iPhone 12 64GB', 'iPhone 13 64GB', true],
    ['Lamp', 'Lamp', false],
  ] as const) {
    expect(measuresDiffer(a, b), `${a} / ${b}`).toBe(differ);
  }
});

describe('listings under review', () => {
  it('suggests the same photo, not a title that is only similar', async () => {
    const [blanket, train] = [await picture(1), await picture(2)];
    await bringIn(ebay, ext('E1', 'Pendleton wool blanket twin', blanket, { price: { amountCents: 6900, currency: 'USD' } }), ext('E2', 'Wooden train set', train));
    await bringIn(facebook, ext('F2', 'Wooden train set toy', await picture(3)), ext('F1', 'Pendleton blanket, wool, twin', await smaller(blanket)));

    expect(await short()).toEqual([
      ['Pendleton blanket, wool, twin', 'Pendleton wool blanket twin', 'photo+title', true],
      ['Wooden train set toy', 'Wooden train set', 'title', false],
    ]);
    const [m] = (await list()).matches;
    expect(m!.from).toMatchObject({ kind: 'listing', listings: [{ marketplace: 'facebook', priceCents: 6500 }] });
    expect(m!.items[0]).toMatchObject({ kind: 'item', listings: [{ marketplace: 'ebay', priceCents: 6900 }] });
    // Our own small copy: the marketplace's address expires.
    expect(m!.from.photoUrl).toBe(`/api/listings/${m!.from.id}/cover`);
    expect(await sharp(await call('GET', `/listings/${m!.from.id}/cover?size=small`)).metadata()).toMatchObject({ format: 'jpeg' });
    expect(await list('?limit=1&offset=1')).toMatchObject({ total: 2, matches: [{ from: { title: 'Wooden train set toy' } }] });
  });

  it('finds an item by its photo where the title pointed to another one', async () => {
    await bringIn(ebay, ext('E1', 'Brass desk lamp vintage', await picture(1)), ext('E2', 'Old table light', await picture(2)));
    await bringIn(facebook, ext('F1', 'Brass desk lamp', await picture(2)));
    expect(await short()).toEqual([['Brass desk lamp', 'Old table light', 'photo', true]]);
    expect((await list()).matches[0]!.items.map((i) => i.title)).toEqual(['Old table light', 'Brass desk lamp vintage']);
  });

  it('leaves it to a person when the photo is not proof', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Nike running shirt blue M', photo));
    await bringIn(facebook, ext('F1', 'Nike running shirt blue', photo));
    // Photographed once, listed in another size.
    await t.db.updateTable('listing').set({ title: 'Nike running shirt blue L' }).where('external_id', '=', 'F1').execute();
    expect((await short())[0]!.slice(2)).toEqual(['photo+title', false]);

    // Two listings on one account, one item.
    await t.db.updateTable('listing').set({ title: 'Nike running shirt blue' }).where('external_id', '=', 'F1').execute();
    expect((await short())[0]![3]).toBe(true);
    await bringIn(facebook, ext('F2', 'Nike running shirt blue', photo));
    expect((await short()).map((m) => m[3])).toEqual([false, false]);
    await t.db.deleteFrom('listing').where('external_id', '=', 'F2').execute();

    // Sold there: linking takes the item down everywhere.
    await t.db.updateTable('listing').set({ status: 'sold' }).where('external_id', '=', 'F1').execute();
    expect((await list()).matches[0]).toMatchObject({ suggested: false, from: { sold: true } });
    await t.db.updateTable('listing').set({ status: 'active' }).where('external_id', '=', 'F1').execute();

    // Up there already.
    const [item] = await items();
    await t.db.insertInto('listing').values({ account_id: facebook, marketplace: 'facebook', item_id: item!.id, link_state: 'linked', external_id: 'F0', status: 'active', title: 'x' }).execute();
    expect((await short())[0]![3]).toBe(false);
    await t.db.deleteFrom('listing').where('external_id', '=', 'F0').execute();
    expect((await short())[0]![3]).toBe(true);

    // Several items have it, then so many that it is a stock photo.
    const twin = async (n: number) => {
      const { id } = await t.db.insertInto('item').values({ title: `Other ${n}`, status: 'active' }).returning('id').executeTakeFirstOrThrow();
      const { id: photoId } = await t.db.insertInto('photo').values({ item_id: id, position: 0 }).returning('id').executeTakeFirstOrThrow();
      await s.photos.write(id, photoId, photo, 'image/jpeg');
    };
    await twin(1);
    expect((await list()).matches.find((m) => m.from.kind === 'listing')).toMatchObject({ reasons: ['photo', 'title'], suggested: false });
    for (const n of [2, 3]) await twin(n);
    expect((await list()).matches.find((m) => m.from.kind === 'listing')).toMatchObject({ reasons: ['title'], suggested: false });
  });

  it('makes another size an item of its own, and still asks when the photo is the same', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Nike running shirt blue M', photo));
    await bringIn(facebook, ext('F1', 'Nike running shirt blue L', photo));
    expect(await items()).toHaveLength(2);
    const [match, ...others] = (await list()).matches;
    expect(others).toEqual([]);
    expect(match).toMatchObject({ from: { kind: 'item' }, suggested: false });
    expect(match!.reasons).toContain('photo');
  });

  it('does not tick two listings of one account for the same item', async () => {
    const [front, back] = [await picture(1), await picture(2)];
    await bringIn(ebay, ext('E1', 'Brass desk lamp', front));
    const [item] = await items();
    const { id } = await t.db.insertInto('photo').values({ item_id: item!.id, position: 1 }).returning('id').executeTakeFirstOrThrow();
    await s.photos.write(item!.id, id, back, 'image/jpeg');
    await bringIn(facebook, ext('F1', 'Brass desk lamp, front', await smaller(front)));
    expect((await short()).map((m) => m[3])).toEqual([true]);
    await bringIn(facebook, ext('F2', 'Brass desk lamp, back', await smaller(back)));
    expect((await short()).map((m) => m.slice(1))).toEqual([
      ['Brass desk lamp', 'photo+title', false],
      ['Brass desk lamp', 'photo+title', false],
    ]);
  });

  it('links everything chosen at once, and skips what changed meanwhile', async () => {
    const photos = await Promise.all([1, 2, 3].map(picture));
    await bringIn(ebay, ext('E1', 'Wool blanket twin', photos[0]), ext('E2', 'Rain jacket yellow', photos[1]), ext('E3', 'Wooden train set', photos[2]));
    await bringIn(facebook, ext('F1', 'Wool blanket twin', photos[0]), ext('F2', 'Rain jacket yellow', photos[1]), ext('F3', 'Wooden train set', photos[2]));
    const { matches } = await list();
    expect(matches.map((m) => m.suggested)).toEqual([true, true, true]);
    const covers = matches.map((m) => s.photos.coverPath(m.from.id));
    expect(await exists(covers[0]!)).toBe(true);
    await call('POST', `/listings/${(await listing('F3')).id}/ignore`);

    expect(await call('POST', '/matches/link', { matches: matches.map(choice) })).toEqual({ linked: 2, skipped: 1 });

    for (const m of matches.filter((x) => x.from.title !== 'Wooden train set')) {
      const l = await t.db.selectFrom('listing').selectAll().where('id', '=', m.from.id).executeTakeFirstOrThrow();
      expect(l).toMatchObject({ item_id: m.items[0]!.id, link_state: 'linked', cover_stored: false, cover_fingerprint: null });
    }
    expect((await listing('F3')).link_state).toBe('ignored');
    for (const path of covers) expect(await exists(path)).toBe(false);
    expect((await list()).total).toBe(0);
    expect(await items()).toHaveLength(3);
  });

  it('moves on to the next item when told it is different, then makes a new one that stays apart', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Brass desk lamp', photo), ext('E2', 'Brass desk lamp small', await picture(2)));
    await bringIn(facebook, ext('F1', 'Brass desk lamp', photo));
    const first = (await list()).matches[0]!;
    expect(first.items[0]!.title).toBe('Brass desk lamp');

    expect(await call('POST', '/matches/different', choice(first))).toEqual({ createdItem: null });
    const second = (await list()).matches[0]!;
    expect(second.items.map((i) => i.title)).toEqual(['Brass desk lamp small']);
    // An import in between doesn't bring the first one back.
    await bringIn(facebook, ext('F1', 'Brass desk lamp', photo));
    expect((await list()).matches[0]!.items[0]!.title).toBe('Brass desk lamp small');

    expect(await call('POST', '/matches/different', choice(second))).toMatchObject({ createdItem: { title: 'Brass desk lamp' } });
    await bringIn(facebook); // The new item's photos.
    expect(await items()).toHaveLength(3);
    expect((await t.db.selectFrom('photo').selectAll().where('storage_key', 'is not', null).execute())).toHaveLength(3);
    expect((await list()).total).toBe(0);
  });

  it('can be made a new item right away, or have no match at all', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Brass desk lamp', photo));
    await bringIn(facebook, ext('F1', 'Brass desk lamp', photo));
    const [m] = (await list()).matches;
    await t.db.deleteFrom('listing').where('external_id', '=', 'E1').execute();
    await t.db.deleteFrom('item').execute();
    expect((await list()).matches).toMatchObject([{ items: [], reasons: [], suggested: false }]);
    expect(await call('POST', '/matches/different', { from: { kind: 'listing', id: m!.from.id }, itemId: null })).toMatchObject({ createdItem: { title: 'Brass desk lamp' } });
    await call('POST', '/matches/different', { from: { kind: 'listing', id: m!.from.id }, itemId: null }, 404);
  });

  it('does not suggest the item a listing was detached from', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Brass desk lamp', photo));
    await bringIn(facebook, ext('F1', 'Brass desk lamp', photo));
    const [m] = (await list()).matches;
    await call('POST', '/matches/link', { matches: [choice(m!)] });
    await call('POST', `/listings/${m!.from.id}/unlink`);
    await bringIn(facebook);
    expect((await listing('F1')).cover_stored).toBe(true);
    expect(await short()).toEqual([['Brass desk lamp', null, '', false]]);
  });

  it('knows an ignored listing again once it is brought back', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Brass desk lamp', photo));
    await bringIn(facebook, ext('F1', 'Brass desk lamp', photo));
    const id = (await listing('F1')).id;
    await call('POST', `/listings/${id}/ignore`);
    expect((await list()).total).toBe(0);
    await call('POST', `/listings/${id}/unlink`);
    await bringIn(facebook);
    expect(await short()).toEqual([['Brass desk lamp', 'Brass desk lamp', 'photo+title', true]]);
  });

  it('fetches the cover of one that waited since before covers were kept', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Brass desk lamp', photo));
    await bringIn(facebook, ext('F1', 'Brass desk lamp', photo));
    await s.photos.removeCovers([(await listing('F1')).id]);
    expect((await short())[0]![2]).toBe('title');
    await bringIn(facebook, ext('F1', 'Brass desk lamp', photo));
    expect((await short())[0]![2]).toBe('photo+title');
  });

  it('deletes the covers of an account that is disconnected', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Brass desk lamp', photo));
    await bringIn(facebook, ext('F1', 'Brass desk lamp', photo));
    const path = s.photos.coverPath((await listing('F1')).id);
    expect(await exists(path)).toBe(true);
    const res = await app.inject({ method: 'DELETE', url: `/api/accounts/${facebook}`, headers });
    expect(res.statusCode).toBe(200);
    expect(await exists(path)).toBe(false);
  });
});

describe('items that may be there twice', () => {
  it('suggests merging the newer one into the older, whatever their titles say', async () => {
    const photo = await picture(1);
    await bringIn(ebay, ext('E1', 'Pendleton blanket', photo));
    await bringIn(facebook, ext('F1', 'Striped wool throw', photo));
    expect(await short()).toEqual([['Striped wool throw', 'Pendleton blanket', 'photo', true]]);
    const [m] = (await list()).matches;
    expect(m!.from).toMatchObject({ kind: 'item', listings: [{ marketplace: 'facebook' }] });

    expect(await call('POST', '/matches/link', { matches: [choice(m!)] })).toEqual({ linked: 1, skipped: 0 });
    expect((await items()).map((i) => i.title)).toEqual(['Pendleton blanket']);
    expect((await listing('F1')).item_id).toBe((await listing('E1')).item_id);
  });

  it('does not tick two that are up on the same account, and keeps them apart when told', async () => {
    const photo = await picture(1);
    await bringIn(facebook, ext('F1', 'Oak chair', photo), ext('F2', 'Pine stool', photo));
    const [m] = (await list()).matches;
    expect(m).toMatchObject({ reasons: ['photo'], suggested: false });
    await call('POST', '/matches/different', choice(m!));
    expect((await list()).total).toBe(0);
  });

  it('links a listing before its item is merged into another', async () => {
    const [lamp, vase] = [await picture(1), await picture(2)];
    await bringIn(ebay, ext('E1', 'Brass desk lamp', lamp), ext('E2', 'Vase', vase));
    await bringIn(facebook, ext('F1', 'Something else', vase));
    const [older, newer] = [await listing('E2'), await listing('F1')];
    const other = (await seedFacebookAccount(s)).id;
    await bringIn(other, ext('G1', 'Something else', await picture(3)));
    const waiting = await listing('G1');
    const out = await call('POST', '/matches/link', {
      matches: [
        { from: { kind: 'item', id: newer.item_id }, itemId: older.item_id },
        { from: { kind: 'listing', id: waiting.id }, itemId: newer.item_id },
      ],
    });
    expect(out).toEqual({ linked: 2, skipped: 0 });
    expect((await listing('G1')).item_id).toBe(older.item_id);
  });
});
