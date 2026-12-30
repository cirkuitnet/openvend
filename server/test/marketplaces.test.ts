import type { MarketplaceDescriptor } from '@openvend/contract';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import type { Scheduler } from '../src/jobs/scheduler.js';
import { hashToken } from '../src/lib/crypto.js';
import type { ListingForm } from '../src/marketplaces/registry.js';
import { FetchMock, type TestDb, createTestDb, testApp, testServices } from './helpers.js';

/**
 * A marketplace that doesn't exist. All of it is here: what follows works without a word about it
 * anywhere else in the server. The app does the same with it in app/test/marketplaces_test.dart.
 */
const swapshop = {
  id: 'swapshop',
  name: 'Swapshop',
  displayName: 'Swapshop Online',
  executor: 'worker',
  jobTypes: ['import_listings', 'post_listing', 'renew_listings'],
  renew: { afterDays: 1, perDay: 3, perVisit: 3 },
  salesPollMinutes: 60,
  importPollMinutes: 0,
  auth: 'browser_session',
  text: { titleMax: 20, advice: '' },
  price: { wholeUnits: true, minCents: 500 },
  listsByDefault: true,
  asks: 'Color and condition.',
} as const satisfies MarketplaceDescriptor;

const swapshopForm: ListingForm = (item, chosen) => ({
  fields: [
    { id: 'condition', label: 'Condition', options: [{ id: '1', name: 'Fine' }, { id: '2', name: 'Worn' }], needs: 'a condition' },
    { id: 'color', label: 'Color', options: [], needs: 'a color' },
  ],
  details: {
    ...chosen,
    conditionId: chosen.conditionId ?? (item.condition === 'New' ? '1' : undefined),
  },
});

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let scheduler: Scheduler;

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch, { EBAY_CLIENT_ID: '', EBAY_CLIENT_SECRET: '', EBAY_RUNAME: '' });
  s.registry.registerWorkerMarketplace(swapshop, swapshopForm);
  ({ app, scheduler } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + 3600_000) }).execute();
  await t.db
    .insertInto('worker')
    .values({
      name: 'w',
      kind: 'browser',
      token_hash: hashToken('ovw_worker'),
      last_seen_at: new Date(),
      capabilities: JSON.stringify([{ marketplace: 'swapshop', jobTypes: swapshop.jobTypes }]),
    })
    .execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

const request = (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object, token = 'ovs_user') =>
  app.inject({ method, url: `/api${path}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) => {
  const res = await request(method, path, payload);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};

it('describes every marketplace to the app, also one this server lacks keys for', async () => {
  const all = await call('GET', '/marketplaces');
  expect(all.map((m: { id: string }) => m.id)).toEqual(['facebook', 'mercari', 'swapshop', 'ebay']);
  expect(all[2]).toMatchObject({ name: 'Swapshop', titleMax: 20, wholePrices: true, minPriceCents: 500, asks: 'Color and condition.' });
  expect(all[2]).not.toHaveProperty('serverSetup');
  expect(all.map((m: { canRenew: boolean }) => m.canRenew)).toEqual([true, false, true, false]);
  expect(all[3]).toMatchObject({ name: 'eBay', serverSetup: expect.stringMatching(/API keys/), setupHint: expect.any(String) });
});

it('takes a new marketplace from its description to a listing', async () => {
  const account = await call('POST', '/accounts', { marketplace: 'swapshop', label: 'Swapshop: Robin' });
  await t.db.updateTable('marketplace_account').set({ status: 'connected', import_finished_at: new Date(), last_import_at: new Date() }).execute();
  await call('PATCH', `/accounts/${account.id}`, { settings: { postHours: { from: 0, to: 0 } } });
  // Its own default: new items go up there.
  expect((await call('GET', '/accounts'))[0].posting).toMatchObject({ canList: true, listItems: true, onForNewItems: true, hold: 'none' });

  const form = await call('POST', '/marketplaces/swapshop/prepare', { title: 'Hat', condition: 'New' });
  expect(form).toMatchObject({ details: { conditionId: '1' }, missing: ['a color'] });
  expect(form.fields.map((f: { label: string }) => f.label)).toEqual(['Condition', 'Color']);
  expect((await request('POST', '/marketplaces/nowhere/prepare', { title: 'Hat' })).statusCode).toBe(404);

  const add = async (details: object) => {
    const { id } = await call('POST', '/items', {
      title: 'Hat',
      description: 'Wool.',
      priceCents: 320,
      condition: 'New',
      marketplaces: [{ accountId: account.id, enabled: true, details }],
    });
    await t.db.insertInto('photo').values({ item_id: id, storage_key: `${id}/1`, issues: [] }).execute();
    return id as string;
  };
  const id = await add({ aspects: { color: ['Red'] } });
  expect((await call('GET', `/items/${id}`)).marketplaces).toMatchObject([{ marketplace: 'swapshop', state: 'waiting', priceCents: 500 }]);

  const claim = async () => {
    await scheduler.tick(new Date(Date.now() + 1000));
    const res = await request('POST', '/worker/jobs/claim', { capabilities: [{ marketplace: 'swapshop', jobTypes: ['post_listing'] }] }, 'ovw_worker');
    return res.statusCode === 200 ? res.json() : null;
  };
  const job = await claim();
  expect(job.payload).toMatchObject({
    title: 'Hat',
    price: { amountCents: 500 },
    details: { conditionId: '1', aspects: { color: ['Red'] } },
  });
  await request('POST', `/worker/jobs/${job.id}/progress`, { publishing: true }, 'ovw_worker');
  expect((await request('POST', `/worker/jobs/${job.id}/complete`, { result: { externalId: '5' } }, 'ovw_worker')).statusCode).toBe(200);
  expect((await call('GET', `/items/${id}`)).marketplaces[0].state).toBe('listed');

  // Its rules for renewing are all it takes, and a worker that says it can.
  await t.db.updateTable('worker').set({ capabilities: JSON.stringify([{ marketplace: 'swapshop', jobTypes: swapshop.jobTypes }]) }).execute();
  const renew = () => call('POST', '/items/bulk/renew', { selection: { ids: [id] } });
  expect(await renew()).toEqual({ listings: 0 });
  await t.db.updateTable('listing').set({ first_seen_at: new Date(Date.now() - 25 * 3600_000), listed_at: null } as object).execute();
  expect(await renew()).toEqual({ listings: 1 });
  await scheduler.tick(new Date());
  const renewal = await request('POST', '/worker/jobs/claim', { capabilities: [{ marketplace: 'swapshop', jobTypes: ['renew_listings'] }] }, 'ovw_worker');
  expect(renewal.json().payload).toMatchObject({ wanted: ['5'], others: [], max: 3 });
  await request('POST', `/worker/jobs/${renewal.json().id}/complete`, { result: { renewed: [{ externalId: '5' }] } }, 'ovw_worker');
  const { listings } = await call('GET', `/items/${id}`);
  expect(listings[0]).toMatchObject({ renewRequestedAt: null, renewedAt: expect.any(String), renewError: null });
  expect(await renew()).toEqual({ listings: 0 });

  // What is missing is said in its own words.
  const other = await add({});
  expect(await claim()).toBeNull();
  expect((await call('GET', `/items/${other}`)).marketplaces[0]).toMatchObject({ state: 'needs_details', missing: ['a color'], error: null });
  const { items } = await call('GET', '/items/to-fix');
  expect(items).toMatchObject([{ id: other, fixes: [{ kind: 'field', accounts: [{ marketplace: 'swapshop' }], fields: [{ label: 'Color' }] }] }]);
  await call('PATCH', `/items/${other}`, {
    marketplaces: [{ accountId: account.id, enabled: true, details: { aspects: { color: ['Red'] } } }],
  });
  expect((await call('GET', `/items/${other}`)).marketplaces[0].state).toBe('waiting');
});
