import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { createDb } from '../src/db/index.js';
import { Remembered } from '../src/db/remembered.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, seedFacebookAccount, seedWorker, testApp, testServices } from './helpers.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let runs = 0;
let titles: Remembered<string[]>;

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
  await t.db.deleteFrom('item').execute();
  runs = 0;
  titles = new Remembered(t.db, async () => {
    runs++;
    return (await t.db.selectFrom('item').select('title').orderBy('title').execute()).map((i) => i.title);
  });
});

/** Long enough that only what is sure to be right is still reused. */
async function later<R>(what: () => Promise<R>): Promise<R> {
  const now = Date.now;
  Date.now = () => now() + 6_000;
  try {
    return await what();
  } finally {
    Date.now = now;
  }
}
const get = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: `/api${url}`, headers: { authorization: 'Bearer ovs_user', ...headers } });
const addItem = (title: string, more: { description?: string; notes?: string } = {}) =>
  t.db.insertInto('item').values({ title, status: 'active', ...more }).returning('id').executeTakeFirstOrThrow();

it('works something out once, until the inventory changes', async () => {
  await addItem('Lamp');
  expect(await titles.get()).toEqual(['Lamp']);
  expect(await titles.get()).toEqual(['Lamp']);
  expect(await later(() => titles.get())).toEqual(['Lamp']);
  expect(runs).toBe(1);
  await addItem('Mug');
  expect(await later(() => titles.get())).toEqual(['Lamp', 'Mug']);
  expect(runs).toBe(2);
});

it('runs a few seconds behind an import, but not behind a person', async () => {
  await titles.get();
  for (const title of ['Lamp', 'Mug', 'Vase']) {
    await addItem(title);
    await titles.get();
  }
  expect(runs).toBe(1);
  titles.forget();
  expect(await titles.get()).toEqual(['Lamp', 'Mug', 'Vase']);
});

it('is no surer than the answer it uses', async () => {
  const other = createDb(t.url, 1);
  const count = new Remembered(t.db, async () => (await titles.get()).length, titles);
  try {
    let save!: () => void;
    let written!: () => void;
    const mayFinish = new Promise<void>((r) => (save = r));
    const isWritten = new Promise<void>((r) => (written = r));
    const saving = other.transaction().execute(async (trx) => {
      await trx.insertInto('item').values({ title: 'Lamp' }).execute();
      written();
      await mayFinish;
    });
    await isWritten;
    expect(await titles.get()).toEqual([]);
    save();
    await saving;
    expect(await count.get()).toBe(0);
    expect(await later(() => count.get())).toBe(1);
  } finally {
    await other.destroy();
  }
});

it('works it out once for everyone who asks at the same time', async () => {
  await Promise.all([titles.get(), titles.get(), titles.get()]);
  expect(runs).toBe(1);
});

it('sees a change that was still being saved when it began', async () => {
  const other = createDb(t.url, 1);
  try {
    let save!: () => void;
    let written!: () => void;
    const mayFinish = new Promise<void>((r) => (save = r));
    const isWritten = new Promise<void>((r) => (written = r));
    const saving = other.transaction().execute(async (trx) => {
      await trx.insertInto('item').values({ title: 'Lamp' }).execute();
      written();
      await mayFinish;
    });
    await isWritten;
    // The count is up already, but the item can't be seen yet.
    expect(await titles.get()).toEqual([]);
    save();
    await saving;
    // Not for longer than a moment.
    expect(await later(() => titles.get())).toEqual(['Lamp']);
  } finally {
    await other.destroy();
  }
});

it('tries again after a failure', async () => {
  let fail = true;
  const shaky = new Remembered(t.db, async () => {
    if (fail) throw new Error('no');
    return 1;
  });
  await expect(shaky.get()).rejects.toThrow('no');
  fail = false;
  expect(await shaky.get()).toBe(1);
});

it('counts what decides about the inventory, and not the check-ins around it', async () => {
  const version = async () => (await sql<{ n: string }>`SELECT last_value AS n FROM inventory_version`.execute(t.db)).rows[0]!.n;
  const counts = async (change: () => Promise<unknown>) => {
    const before = await version();
    await change();
    return (await version()) !== before;
  };
  const account = await seedFacebookAccount(s);
  const worker = await seedWorker(s, ['post_listing']);
  const { id: itemId } = await addItem('Lamp');
  const job = (type: string) => t.db.insertInto('job').values({ type, executor: 'worker', item_id: itemId, account_id: account.id }).returning('id').executeTakeFirstOrThrow();

  expect(await counts(() => t.db.updateTable('marketplace_account').set({ last_import_at: new Date(), updated_at: new Date() }).execute())).toBe(false);
  expect(await counts(() => t.db.updateTable('marketplace_account').set({ settings: JSON.stringify({ listItems: true }) }).execute())).toBe(true);
  expect(await counts(() => t.db.updateTable('worker').set({ last_seen_at: new Date(), capabilities: JSON.stringify([{ marketplace: 'facebook', jobTypes: ['post_listing'] }]) }).execute())).toBe(false);
  expect(await counts(() => t.db.updateTable('worker').set({ revoked_at: new Date() }).where('id', '=', worker).execute())).toBe(true);
  expect(await counts(() => job('check_sales'))).toBe(false);
  const { id } = await job('post_listing');
  expect(await counts(() => t.db.updateTable('job').set({ lease_expires_at: new Date() }).where('id', '=', id).execute())).toBe(false);
  expect(await counts(() => t.db.updateTable('job').set({ status: 'failed' }).where('id', '=', id).execute())).toBe(true);
  expect(await counts(() => t.db.deleteFrom('job').where('id', '=', id).execute())).toBe(true);
});

it('lists items without their long texts, and compresses the answer', async () => {
  const { id } = await addItem('Lamp', { description: 'Heavy. '.repeat(500), notes: 'Shelf B' });
  for (let i = 0; i < 10; i++) await addItem(`Mug ${i}`);
  const list = (await get('/items')).json();
  expect(list.items).toHaveLength(11);
  expect(list.items.find((i: { id: string }) => i.id === id)).toMatchObject({ title: 'Lamp', description: '', notes: '', listings: [] });
  expect((await get(`/items/${id}`)).json()).toMatchObject({ description: 'Heavy. '.repeat(500), notes: 'Shelf B' });

  expect((await get('/items', { 'accept-encoding': 'gzip' })).headers['content-encoding']).toBe('gzip');
  expect((await get('/items')).headers['content-encoding']).toBeUndefined();
});

it('says whether a worker looks for sales', async () => {
  await t.db.deleteFrom('marketplace_account').execute();
  await t.db.deleteFrom('worker').execute();
  await seedFacebookAccount(s);
  const online = async () => (await get('/accounts')).json()[0].workerOnline;
  expect(await online()).toBe(false);
  const worker = await seedWorker(s);
  const seen = (minutesAgo: number) => t.db.updateTable('worker').set({ last_seen_at: new Date(Date.now() - minutesAgo * 60_000) }).where('id', '=', worker).execute();
  await seen(1);
  expect(await online()).toBe(true);
  await seen(10);
  expect(await online()).toBe(false);
});
