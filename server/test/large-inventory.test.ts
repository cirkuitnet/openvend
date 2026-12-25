import { randomUUID } from 'node:crypto';
import { access, rm } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, seedFacebookAccount, testApp, testServices } from './helpers.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
const get = (url: string) => app.inject({ method: 'GET', url: `/api${url}`, headers: { authorization: 'Bearer ovs_user' } });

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

const exists = (path: string) => access(path).then(() => true, () => false);

async function store(body: Buffer, type = 'image/jpeg') {
  const { id: itemId } = await t.db.insertInto('item').values({ title: 'Lamp' }).returning('id').executeTakeFirstOrThrow();
  const id = randomUUID();
  await t.db.insertInto('photo').values({ id, item_id: itemId, position: 0 }).execute();
  await s.photos.write(itemId, id, body, type);
  const { storage_key } = await t.db.selectFrom('photo').select('storage_key').where('id', '=', id).executeTakeFirstOrThrow();
  return { id, key: storage_key! };
}

it('serves a small version of a photo, also of one stored before there were any', async () => {
  const { id, key } = await store(await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#48a' } }).jpeg().toBuffer());
  const thumbnail = (await s.photos.thumbnail(key))!;
  await rm(thumbnail);

  // Asked for by several screens at once.
  const answers = await Promise.all([1, 2, 3].map(() => get(`/photos/${id}/file?size=small`)));
  for (const r of answers) {
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('image/jpeg');
    expect(await sharp(r.rawPayload).metadata()).toMatchObject({ width: 640, height: 480 });
  }
  expect(await sharp((await get(`/photos/${id}/file`)).rawPayload).metadata()).toMatchObject({ width: 1600, height: 1200 });

  await s.photos.remove(key);
  expect(await exists(thumbnail)).toBe(false);
  expect(await exists(s.photos.path(key))).toBe(false);
});

it('serves the photo itself when it cannot make a small one, and still makes the next', async () => {
  const odd = await store(Buffer.from('not really a photo'), 'image/heic');
  const r = await get(`/photos/${odd.id}/file?size=small`);
  expect(r.statusCode).toBe(200);
  expect(r.headers['content-type']).toBe('image/heic');
  expect(r.body).toBe('not really a photo');
  const fine = await store(await sharp({ create: { width: 900, height: 900, channels: 3, background: '#a84' } }).png().toBuffer(), 'image/png');
  expect((await get(`/photos/${fine.id}/file?size=small`)).headers['content-type']).toBe('image/jpeg');
});

it('hands out the review queue in pages', async () => {
  const account = await seedFacebookAccount(s);
  // An import adds many in one transaction, so at the same time.
  await t.db
    .insertInto('listing')
    .values(
      Array.from({ length: 25 }, (_, i) => ({
        account_id: account.id,
        marketplace: 'facebook',
        link_state: 'review' as const,
        external_id: `fb${i}`,
        status: 'active' as const,
        title: `Listing ${i}`,
      })),
    )
    .execute();
  const page = async (query: string) => (await get(`/listings/review${query}`)).json().map((l: { id: string }) => l.id) as string[];
  const all = await page('');
  expect(all).toHaveLength(25);
  expect([...(await page('?limit=10')), ...(await page('?limit=10&offset=10')), ...(await page('?limit=10&offset=20'))]).toEqual(all);
});
