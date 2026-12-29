import { createVerify, generateKeyPairSync } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { raiseAlert } from '../src/inventory/alerts.js';
import type { ServerJobRunner } from '../src/jobs/runner.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, json, seedEbayAccount, seedFacebookAccount, testApp, testServices } from './helpers.js';

const APP = 'io.github.cirkuitnet.openvend';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const KEY = { type: 'service_account', project_id: 'openvend-home', client_email: 'push@openvend-home.iam.gserviceaccount.com', private_key: privateKey };

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let runner: ServerJobRunner;
let net: FetchMock;
let ebay: string;
let facebook: string;

beforeAll(async () => {
  t = await createTestDb();
  for (const [name, is_admin] of [['Sam', true], ['Robin', false]] as const) {
    const u = await t.db.insertInto('app_user').values({ email: `${name}@example.com`, name, password_hash: 'x', is_admin }).returning('id').executeTakeFirstOrThrow();
    await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken(`ovs_${name}`), expires_at: new Date(Date.now() + 3600_000) }).execute();
  }
});
afterAll(async () => {
  await app?.close();
  await t.drop();
});
beforeEach(async () => {
  await app?.close();
  for (const table of ['push_device', 'push_settings', 'alert', 'job', 'sale_event', 'listing', 'item', 'marketplace_account'] as const) await t.db.deleteFrom(table).execute();
  net = new FetchMock();
  s = await testServices(t.db, net.fetch);
  ({ app, runner } = await testApp(s));
  ebay = (await seedEbayAccount(s)).id;
  facebook = (await seedFacebookAccount(s)).id;
  google();
});

/** A Firebase project that already has the Android app, but not the one for iPhones. */
function google(slow = false) {
  const encode = (text: string) => Buffer.from(text).toString('base64');
  let polls = 0;
  net
    .on((r) => r.url.host === 'oauth2.googleapis.com', () => json({ access_token: 'google-token', expires_in: 3599 }))
    .on((r) => r.url.host === 'firebase.googleapis.com', (r) => {
      const path = `${r.method} ${r.url.pathname.replace('/v1beta1/', '')}`;
      switch (path) {
        case 'GET projects/openvend-home/androidApps':
          return json({ apps: [{ appId: '1:42:android:other', packageName: 'com.example' }, { appId: '1:42:android:aa', packageName: APP }] });
        case 'GET projects/openvend-home/androidApps/1%3A42%3Aandroid%3Aaa/config':
          return json({
            configFileContents: encode(
              JSON.stringify({
                project_info: { project_number: '42', project_id: 'openvend-home' },
                client: [
                  { client_info: { mobilesdk_app_id: '1:42:android:other', android_client_info: { package_name: 'com.example' } }, api_key: [{ current_key: 'other' }] },
                  { client_info: { mobilesdk_app_id: '1:42:android:aa', android_client_info: { package_name: APP } }, api_key: [{ current_key: 'android-key' }] },
                ],
              }),
            ),
          });
        case 'GET projects/openvend-home/iosApps':
          return json({});
        case 'POST projects/openvend-home/iosApps':
          return json(slow ? { name: 'operations/1' } : { name: 'operations/1', done: true, response: { appId: '1:42:ios:bb' } });
        case 'GET operations/1':
          return json(++polls < 2 ? { name: 'operations/1' } : { name: 'operations/1', done: true, response: { appId: '1:42:ios:bb' } });
        case 'GET projects/openvend-home/iosApps/1%3A42%3Aios%3Abb/config':
          return json({
            configFileContents: encode(
              '<plist><dict>\n\t<key>API_KEY</key>\n\t<string>ios-key</string>\n\t<key>GCM_SENDER_ID</key>\n\t<string>42</string>\n\t<key>GOOGLE_APP_ID</key>\n\t<string>1:42:ios:bb</string>\n</dict></plist>',
            ),
          });
      }
      return json({ error: { message: `no ${path}` } }, 404);
    })
    .on((r) => r.url.host === 'fcm.googleapis.com', () => json({ name: 'sent' }));
}
const fcm = (status: number, errorCode: string, message = 'No') =>
  net.on((r) => r.url.host === 'fcm.googleapis.com', () => json({ error: { code: status, message, status: 'X', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }] } }, status));
const sent = () => net.calls.filter((c) => c.url.host === 'fcm.googleapis.com').map((c) => JSON.parse(c.body).message);

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: object, who = 'Robin') =>
  app.inject({ method, url: `/api${path}`, headers: { authorization: `Bearer ovs_${who}` }, ...(payload ? { payload } : {}) });
const connect = async () => expect((await call('PUT', '/push/settings', { key: JSON.stringify(KEY) }, 'Sam')).statusCode).toBe(200);
const phone = async (who: string, more: object = {}) =>
  expect((await call('PUT', '/push/device', { fid: `fid-${who}`, platform: 'android', sales: true, problems: true, ...more }, who)).statusCode).toBe(200);
const runJobs = async () => {
  for (;;) {
    const job = await s.queue.claim({ executor: 'server', owner: 'test', types: ['push'] });
    if (!job) return;
    await runner.execute(job);
  }
};
const item = async (title = 'Brass lamp') =>
  (await t.db.insertInto('item').values({ title, status: 'active', quantity: 1, price_cents: 3000 }).returning('id').executeTakeFirstOrThrow()).id;
const listing = (item_id: string, account_id: string, marketplace: string, external_id: string) =>
  t.db.insertInto('listing').values({ account_id, marketplace, external_id, title: 'Lamp', price_cents: 2500, currency: 'USD', status: 'active', quantity: 1, link_state: 'linked', item_id }).returningAll().executeTakeFirstOrThrow();
const sell = (externalListingId: string, more: { soldAt?: Date; cancelled?: boolean } = {}) =>
  t.db.transaction().execute((trx) =>
    s.inventory.recordSale(
      trx,
      ebay,
      { externalListingId, orderId: 'O1', lineId: '1', quantity: 1, price: { amountCents: 2450, currency: 'USD' }, soldAt: (more.soldAt ?? new Date(Date.now() + 1000)).toISOString(), cancelled: more.cancelled ?? false },
      'api',
    ),
  );

it('connects a project with one key, and adds the app that is missing', async () => {
  google(true);
  expect((await call('GET', '/push?platform=ios')).json()).toEqual({});
  await connect();
  expect((await call('GET', '/push?platform=ios')).json()).toEqual({ options: { apiKey: 'ios-key', appId: '1:42:ios:bb', messagingSenderId: '42', projectId: 'openvend-home' } });
  expect((await call('GET', '/push?platform=android')).json().options.apiKey).toBe('android-key');
  const created = net.calls.filter((c) => c.method === 'POST' && c.url.host === 'firebase.googleapis.com').map((c) => JSON.parse(c.body));
  expect(created).toEqual([{ bundleId: APP, displayName: 'OpenVend' }]);
  // Signed with the key, and asked for once.
  const tokens = net.calls.filter((c) => c.url.host === 'oauth2.googleapis.com');
  expect(tokens).toHaveLength(1);
  const [head, claims, signature] = new URLSearchParams(tokens[0]!.body).get('assertion')!.split('.');
  expect(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(publicKey, signature!, 'base64url')).toBe(true);
  // The key never comes back, and isn't readable in the database.
  expect((await call('GET', '/push/settings', undefined, 'Sam')).body).not.toContain('PRIVATE');
  expect((await t.db.selectFrom('push_settings').select('key').executeTakeFirstOrThrow()).key.toString('latin1')).not.toContain('PRIVATE');
});

it('is for an admin to set up, and says what is wrong with a file', async () => {
  expect((await call('PUT', '/push/settings', { key: '{}' })).statusCode).toBe(403);
  expect((await call('GET', '/push/settings')).statusCode).toBe(403);
  for (const key of ['nonsense', '{"project_info":{}}', JSON.stringify({ ...KEY, project_id: '../../evil' })]) {
    const res = await call('PUT', '/push/settings', { key }, 'Sam');
    expect(res.statusCode).toBe(424);
    expect(res.json().message).toContain("isn't the private key");
  }
  expect(net.calls).toEqual([]);
  net.on((r) => r.url.host === 'oauth2.googleapis.com', () => json({ error: 'invalid_grant' }, 400));
  expect((await call('PUT', '/push/settings', { key: JSON.stringify(KEY) }, 'Sam')).json().message).toContain('may have been deleted');
});

it('tells every phone that wants to know about a sale, once', async () => {
  await connect();
  await phone('Sam');
  await phone('Robin', { platform: 'ios', problems: false });
  const id = await item();
  await listing(id, ebay, 'ebay', 'E1');
  await listing(id, facebook, 'facebook', 'F1');
  await sell('E1');
  await sell('E1');
  await runJobs();
  const messages = sent();
  const sales = messages.filter((m) => m.notification.title.startsWith('Sold'));
  expect(sales.map((m) => m.fid).sort()).toEqual(['fid-Robin', 'fid-Sam']);
  expect(sales[0].notification).toEqual({ title: 'Sold on eBay for $24.50', body: 'Brass lamp' });
  expect(sales[0].data).toEqual({ path: `/items/${id}` });
  expect(sales.find((m) => m.fid === 'fid-Sam').android).toMatchObject({ priority: 'HIGH', notification: { channel_id: 'sales' } });
  expect(sales.find((m) => m.fid === 'fid-Robin').apns.payload.aps).toEqual({ sound: 'default', 'thread-id': 'sales' });
  // Nothing takes the Facebook listing down here. Only Sam asked to hear about that.
  const rest = messages.filter((m) => !sales.includes(m));
  expect(rest).toHaveLength(1);
  expect(rest[0]).toMatchObject({ fid: 'fid-Sam', notification: { title: 'Take it down on Facebook Marketplace', body: expect.stringContaining('Brass lamp') }, data: { path: '/alerts' } });
  // They don't clutter the list of what OpenVend is doing.
  expect((await call('GET', '/jobs')).json().map((j: { type: string }) => j.type)).not.toContain('push');
});

it('says what it was listed for when the marketplace keeps the price to itself', async () => {
  await connect();
  await phone('Robin');
  const l = await listing(await item(), facebook, 'facebook', 'F1');
  await t.db.transaction().execute((trx) => s.inventory.applyStatusUpdate(trx, l, 'sold', 'worker'));
  await runJobs();
  expect(sent()[0].notification).toEqual({ title: 'Sold on Facebook Marketplace', body: 'Brass lamp, listed at $25' });
});

it('leaves out old orders, cancelled ones, and sales someone entered themselves', async () => {
  await connect();
  await phone('Robin', { problems: false });
  const id = await item();
  await listing(id, ebay, 'ebay', 'E1');
  await sell('E1', { soldAt: new Date(Date.now() - 86_400_000) });
  await listing(await item(), ebay, 'ebay', 'E2');
  await t.db.deleteFrom('sale_event').execute();
  await sell('E2', { cancelled: true });
  await s.inventory.recordManualSale(await item(), {});
  await runJobs();
  expect(sent()).toEqual([]);
});

it('says nothing that is over by the time it would go out', async () => {
  await connect();
  await phone('Robin');
  await raiseAlert(t.db, { kind: 'auth_required', message: 'x', accountId: facebook });
  await t.db.updateTable('alert').set({ resolved_at: new Date() }).execute();
  await runJobs();
  expect(sent()).toEqual([]);
  await raiseAlert(t.db, { kind: 'auth_required', message: 'x', accountId: facebook });
  await raiseAlert(t.db, { kind: 'import_review', message: 'x', accountId: facebook });
  await runJobs();
  expect(sent().map((m) => m.notification.title)).toEqual(['Sign in to Facebook Marketplace again']);
});

it('leaves out a listing someone takes down while the item is for sale', async () => {
  await connect();
  await phone('Robin');
  const id = await item();
  await listing(id, facebook, 'facebook', 'F1');
  await t.db.transaction().execute((trx) => s.inventory.requestDelists(trx, { id, title: 'Brass lamp' }, { reason: 'manual' }));
  expect((await call('GET', '/alerts')).json().map((a: { kind: string }) => a.kind)).toEqual(['manual_delist']);
  await runJobs();
  expect(sent()).toEqual([]);
});

it('keeps a phone logged in for as long as it is used', async () => {
  await connect();
  await phone('Robin');
  await call('GET', '/push?platform=android');
  const { expires_at } = await t.db.selectFrom('session').select('expires_at').where('token_hash', '=', hashToken('ovs_Robin')).executeTakeFirstOrThrow();
  expect(expires_at.getTime()).toBeGreaterThan(Date.now() + 86_400_000);
});

it('forgets a phone that is gone, and one that logs out', async () => {
  await connect();
  await phone('Robin');
  fcm(404, 'UNREGISTERED');
  await raiseAlert(t.db, { kind: 'auth_required', message: 'x', accountId: facebook });
  await runJobs();
  // It keeps its choice, for when the app says its new id.
  expect((await call('GET', '/push?platform=android')).json().device).toEqual({ sales: true, problems: true });
  expect((await call('GET', '/push/settings', undefined, 'Sam')).json().phones).toEqual([]);
  expect((await call('POST', '/push/test')).statusCode).toBe(409);
  await raiseAlert(t.db, { kind: 'checkpoint', message: 'x', accountId: facebook });
  expect(await t.db.selectFrom('alert').select('kind').execute()).toEqual([{ kind: 'auth_required' }, { kind: 'checkpoint' }]);
  expect(await t.db.selectFrom('job').select('id').where('type', '=', 'push').execute()).toHaveLength(1);

  await phone('Robin', { sales: false });
  expect((await call('GET', '/push?platform=android')).json().device).toEqual({ fid: 'fid-Robin', sales: false, problems: true });
  // The same phone with someone else logged in.
  await call('PUT', '/push/device', { fid: 'fid-Robin', platform: 'android', sales: true, problems: true }, 'Sam');
  expect((await call('GET', '/push/settings', undefined, 'Sam')).json().phones).toEqual([{ platform: 'android', userName: 'Sam' }]);
  const extra = await t.db.selectFrom('app_user').select('id').where('name', '=', 'Sam').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: extra.id, token_hash: hashToken('ovs_brief'), expires_at: new Date(Date.now() + 3600_000) }).execute();
  await phone('brief');
  await call('POST', '/auth/logout', undefined, 'brief');
  expect((await call('GET', '/push/settings', undefined, 'Sam')).json().phones).toHaveLength(1);
});

it('raises an alert when Firebase or Apple refuses, and tries again when they are busy', async () => {
  await connect();
  await phone('Robin', { platform: 'ios' });
  fcm(401, 'THIRD_PARTY_AUTH_ERROR');
  const test = await call('POST', '/push/test');
  expect(test.statusCode).toBe(424);
  expect(test.json().message).toContain('APNs key');
  await raiseAlert(t.db, { kind: 'auth_required', message: 'x', accountId: facebook });
  await runJobs();
  const failed = await t.db.selectFrom('alert').select('message').where('kind', '=', 'push_failed').execute();
  expect(failed).toEqual([{ message: expect.stringContaining('APNs key') }]);

  // Only an admin can do something about it.
  const alerts = async (who: string) => [(await call('GET', '/alerts', undefined, who)).json().length, (await call('GET', '/stats', undefined, who)).json().openAlerts];
  expect(await alerts('Sam')).toEqual([2, 2]);
  expect(await alerts('Robin')).toEqual([1, 1]);
  google();
  expect((await call('POST', '/push/test')).statusCode).toBe(200);
  expect(await alerts('Sam')).toEqual([1, 1]);

  fcm(503, 'UNAVAILABLE');
  await t.db.deleteFrom('alert').execute();
  await raiseAlert(t.db, { kind: 'auth_required', message: 'x', accountId: facebook });
  await runJobs();
  expect(await t.db.selectFrom('job').select(['status', 'attempts']).where('type', '=', 'push').where('status', '=', 'queued').execute()).toEqual([{ status: 'queued', attempts: 1 }]);
});

it('starts over with another project, and forgets everything when it is turned off', async () => {
  await connect();
  await phone('Robin');
  await connect();
  expect(await t.db.selectFrom('push_device').select('fid').execute()).toHaveLength(1);
  await call('DELETE', '/push/settings', undefined, 'Sam');
  expect(await t.db.selectFrom('push_device').select('fid').execute()).toEqual([]);
  expect((await call('PUT', '/push/device', { fid: 'x', platform: 'ios', sales: true, problems: true })).statusCode).toBe(409);
  expect((await call('POST', '/push/test')).statusCode).toBe(404);
});
