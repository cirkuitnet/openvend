import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { checkMode, keepMode } from '../src/db/mode.js';
import { hashToken, newToken } from '../src/lib/crypto.js';
import { setupCode } from '../src/lib/setup-code.js';
import { FetchMock, type TestDb, createTestDb, seedFacebookAccount, testApp, testServices } from './helpers.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let admin: string;

const call = (method: 'GET' | 'POST', url: string, token = admin, payload?: object) =>
  app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch, { OPENVEND_MODE: 'dev' });
  ({ app } = await testApp(s));
  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { setupCode: setupCode(s.config.SECRET_KEY), email: 'sam@example.com', name: 'Sam', password: 'correct horse battery' },
  });
  admin = setup.json().token;
  // Not the cookie of a real instance on another port of the same address.
  expect(setup.headers['set-cookie']).toContain('ov_session_dev=ovs_');
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

describe('configuration', () => {
  const env = { DATABASE_URL: 'x', SECRET_KEY: 'x'.repeat(32), OPENVEND_MODE: 'dev' };
  const keys = { EBAY_CLIENT_ID: 'Sam-App-SBX-1', EBAY_CLIENT_SECRET: 'SBX-1', EBAY_RUNAME: 'Sam-App' };

  it('takes sandbox keys only', () => {
    expect(loadConfig({ ...env, ...keys })).toMatchObject({ dev: true, ebay: { env: 'sandbox' } });
    for (const wrong of [{ EBAY_ENV: 'production' }, { EBAY_CLIENT_ID: 'Sam-App-PRD-1' }, { EBAY_CLIENT_SECRET: 'PRD-1' }]) {
      expect(() => loadConfig({ ...env, ...keys, ...wrong }), JSON.stringify(wrong)).toThrow('sandbox');
      expect(loadConfig({ ...env, ...keys, ...wrong, OPENVEND_MODE: 'normal' }).dev).toBe(false);
    }
  });
});

describe('the database', () => {
  it('stays with the mode it was first used in', async () => {
    // In use from before the mode was kept: real.
    await expect(checkMode(t.db, true)).rejects.toThrow('in use');
    await checkMode(t.db, false);

    await keepMode(t.db, true);
    await keepMode(t.db, false);
    await checkMode(t.db, true);
    await expect(checkMode(t.db, false)).rejects.toThrow('dev instance');

    await t.db.updateTable('server_mode').set({ dev: false }).execute();
    await expect(checkMode(t.db, true)).rejects.toThrow('real inventory');
    await t.db.deleteFrom('server_mode').execute();
  });

  it('is free to take when it is new', async () => {
    const fresh = await createTestDb();
    await checkMode(fresh.db, true);
    await fresh.drop();
  });
});

describe('workers', () => {
  it('have to be in dev mode as well', async () => {
    const token = newToken('ovw');
    await t.db.insertInto('worker').values({ name: 'W', kind: 'browser', token_hash: hashToken(token) }).execute();
    const me = async (to: FastifyInstance, headers = {}) =>
      (await to.inject({ method: 'GET', url: '/api/worker/me', headers: { authorization: `Bearer ${token}`, ...headers } })).statusCode;
    const dev = { 'x-openvend-mode': 'dev' };
    expect([await me(app), await me(app, dev)]).toEqual([403, 200]);
    const { app: real } = await testApp(await testServices(t.db, new FetchMock().fetch));
    expect([await me(real), await me(real, dev)]).toEqual([200, 403]);
    await real.close();
  });
});

describe('test data', () => {
  it('fills the instance and wipes it, keeping logins and accounts', async () => {
    const account = await seedFacebookAccount(s);
    await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date(), import_scanned: 7 }).execute();
    const added = (await call('POST', '/dev/samples')).json().added as number;
    const { items } = (await call('GET', '/items?limit=100')).json();
    expect(items).toHaveLength(added);
    expect(new Set(items.map((i: { status: string }) => i.status))).toEqual(new Set(['active', 'draft', 'sold']));
    expect((await call('GET', '/duplicates')).json().total).toBe(1);
    const photos = await t.db.selectFrom('photo').selectAll().execute();
    expect(photos.every((p) => p.storage_key)).toBe(true);
    expect(photos.filter((p) => p.issues?.length).map((p) => p.issues)).toEqual([['blurry']]);

    const item_id = items[0].id;
    const listing = { account_id: account.id, marketplace: 'facebook', external_id: '1', link_state: 'linked', status: 'active', title: 'x', item_id } as const;
    await t.db.insertInto('listing').values(listing).execute();
    await t.db.insertInto('job').values({ type: 'check_sales', executor: 'worker', account_id: account.id, item_id }).execute();

    expect((await call('POST', '/dev/wipe')).statusCode).toBe(200);
    for (const table of ['item', 'photo', 'listing', 'sale_event', 'job', 'tag', 'item_tag'] as const) {
      expect(await t.db.selectFrom(table).selectAll().execute(), table).toEqual([]);
    }
    const files = await readdir(join(s.config.UPLOAD_DIR, 'items'), { recursive: true, withFileTypes: true });
    expect(files.filter((f) => f.isFile())).toEqual([]);
    expect((await call('GET', '/accounts')).json()).toMatchObject([{ id: account.id, status: 'connected' }]);
    expect(await t.db.selectFrom('marketplace_account').selectAll().executeTakeFirst()).toMatchObject({ import_finished_at: null, import_scanned: 0 });
  });

  it('is for admins, and only there in dev mode', async () => {
    await call('POST', '/users', admin, { email: 'robin@example.com', name: 'Robin', password: 'another long one' });
    const robin = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'robin@example.com', password: 'another long one' } })).json().token;
    expect((await call('POST', '/dev/wipe', robin)).statusCode).toBe(403);
    expect((await call('GET', '/auth/status')).json().dev).toBe(true);
    const { app: real } = await testApp(await testServices(t.db, new FetchMock().fetch));
    for (const url of ['/api/dev/wipe', '/api/dev/samples']) {
      expect((await real.inject({ method: 'POST', url, headers: { authorization: `Bearer ${admin}` } })).statusCode).toBe(404);
    }
    await real.close();
  });
});
