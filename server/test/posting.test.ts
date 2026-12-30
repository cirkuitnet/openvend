import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { DEFAULT_POSTING, markedUp, nextPostAt } from '../src/inventory/posting.js';
import type { ServerJobRunner } from '../src/jobs/runner.js';
import type { Scheduler } from '../src/jobs/scheduler.js';
import { hashToken } from '../src/lib/crypto.js';
import { facebookDescriptor } from '../src/marketplaces/facebook/descriptor.js';
import { FetchMock, type TestDb, createTestDb, seedEbayAccount, seedFacebookAccount, seedWorker, testApp, testServices } from './helpers.js';

const HOUR = 3600_000;
let t: TestDb;
let s: Services;
let app: FastifyInstance;
let runner: ServerJobRunner;
let scheduler: Scheduler;
let ebay: string;
let facebook: string;
/** What the marketplace answers to a post. */
let answer: () => { externalId: string };
let posted: Record<string, unknown>[];
const headers = { authorization: 'Bearer ovs_user' };

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  // Stands in for eBay, whose own rules are tested in ebay-posting.test.ts.
  s.registry.registerServerAdapter({
    descriptor: {
      id: 'ebay',
      name: 'eBay',
      displayName: 'eBay',
      listsByDefault: true,
      executor: 'server',
      jobTypes: ['import_listings', 'delist', 'post_listing'],
      salesPollMinutes: 0,
      importPollMinutes: 0,
      renew: null,
      auth: 'oauth',
      text: { titleMax: 80, advice: '' },
    },
    context: async () => null,
    postListing: async (_, payload) => {
      posted.push(payload);
      return answer();
    },
  });
  ({ app, runner, scheduler } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + HOUR * 1000) }).execute();
  await t.db.insertInto('worker').values({ name: 'w', kind: 'browser', token_hash: hashToken('ovw_worker') }).execute();
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  for (const table of ['alert', 'job', 'listing', 'photo', 'item', 'marketplace_account'] as const) await t.db.deleteFrom(table).execute();
  ebay = (await seedEbayAccount(s)).id;
  facebook = (await seedFacebookAccount(s)).id;
  await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date(), last_import_at: new Date(), sales_checked_until: new Date() }).execute();
  await settings(ebay, { listItems: true, postHours: { from: 0, to: 0 } });
  posted = [];
  answer = () => ({ externalId: `E${posted.length}` });
});

const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) => {
  const res = await app.inject({ method, url: `/api${path}`, headers, ...(payload ? { payload } : {}) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const settings = (id: string, values: object) => call('PATCH', `/accounts/${id}`, { settings: values });
const account = async (id: string) => (await call('GET', '/accounts')).find((a: { id: string }) => a.id === id);
const on = async (itemId: string, id = ebay) => (await call('GET', `/items/${itemId}`)).marketplaces.find((m: { accountId: string }) => m.accountId === id);
const photo = (itemId: string) => t.db.insertInto('photo').values({ item_id: itemId, storage_key: `${itemId}/1`, issues: [] }).execute();
async function add(fields: object = {}, withPhoto = true): Promise<string> {
  const { id } = await call('POST', '/items', { title: 'Wool coat', priceCents: 2000, marketplaces: [{ accountId: ebay, enabled: true }], ...fields });
  if (withPhoto) await photo(id);
  return id;
}
/** An item that came in with a Facebook import. */
async function imported(n: number): Promise<string> {
  await s.db.transaction().execute((trx) =>
    s.importer.apply(
      trx,
      facebook,
      { listings: [{ externalId: `F${n}`, status: 'active', title: `Imported thing ${n}`, description: 'As described.', price: { amountCents: 1000 * n, currency: 'USD' }, photoUrls: [] }], complete: false, reachedEnd: true },
      { source: 'worker' },
    ),
  );
  const { item_id } = await t.db.selectFrom('listing').select('item_id').where('external_id', '=', `F${n}`).executeTakeFirstOrThrow();
  await photo(item_id!);
  return item_id!;
}
/** One round of the scheduler, then whatever it queued on the server. */
async function round(now = new Date()): Promise<void> {
  await scheduler.tick(now);
  for (;;) {
    const job = await s.queue.claim({ executor: 'server', owner: 'test', types: ['post_listing', 'delist'] });
    if (!job) return;
    await runner.execute(job);
  }
}
const later = (hours: number) => new Date(Date.now() + hours * HOUR);

describe('prices', () => {
  it('add the markup, to the cent', () => {
    expect(markedUp(1999, 10)).toBe(2199);
    expect(markedUp(1000, 12.5)).toBe(1125);
    expect(markedUp(1000, 0)).toBe(1000);
    expect(markedUp(null, 10)).toBeNull();
  });

  it('follow the item on each marketplace, unless one has its own', async () => {
    await settings(ebay, { markupPercent: 15 });
    const id = await add({ marketplaces: [{ accountId: ebay, enabled: true }, { accountId: facebook, enabled: true, priceCents: 1800 }] });
    expect(await on(id)).toMatchObject({ enabled: true, ownPriceCents: null, priceCents: 2300 });
    expect(await on(id, facebook)).toMatchObject({ ownPriceCents: 1800, priceCents: 1800 });
    await call('PATCH', `/items/${id}`, { priceCents: 4000 });
    expect((await on(id)).priceCents).toBe(4600);
    expect((await on(id, facebook)).priceCents).toBe(1800);
  });
});

describe('the time of the next post', () => {
  const at = (h: number, m = 0, day = 24) => new Date(2026, 11, day, h, m);
  const s10 = { postsPerDay: 10, postHours: { from: 9, to: 21 } };

  it('spreads a day evenly, and goes on the next morning', () => {
    expect(nextPostAt(s10, null, at(12))).toEqual(at(12));
    expect(nextPostAt(s10, at(12), at(12, 1))).toEqual(at(13, 12));
    expect(nextPostAt(s10, at(20, 30), at(20, 31))).toEqual(at(9, 0, 25));
    expect(nextPostAt(s10, null, at(6))).toEqual(at(9));
    expect(nextPostAt({ postsPerDay: 24, postHours: { from: 0, to: 0 } }, at(23, 30), at(23, 31))).toEqual(at(0, 30, 25));
  });

  it('waits for tomorrow once the day has had its share', () => {
    expect(nextPostAt(s10, at(12), at(16), 9)).toEqual(at(16));
    expect(nextPostAt(s10, at(12), at(16), 10)).toEqual(at(9, 0, 25));
    expect(nextPostAt(s10, null, at(8), 10)).toEqual(at(9, 0, 25));
    expect(nextPostAt({ postsPerDay: 3, postHours: { from: 0, to: 0 } }, null, at(16), 3)).toEqual(at(0, 0, 25));
  });

  it('never goes over the daily amount', () => {
    for (const postsPerDay of [1, 7, 10, 250]) {
      const perDay = new Map<number, number>();
      let last: Date | null = null;
      for (let now = at(15).getTime(); now < at(15, 0, 28).getTime(); now += 60_000) {
        const tick = new Date(now);
        if (nextPostAt({ ...s10, postsPerDay }, last, tick) > tick) continue;
        last = tick;
        perDay.set(tick.getDate(), (perDay.get(tick.getDate()) ?? 0) + 1);
      }
      expect(Math.max(...perDay.values())).toBeLessThanOrEqual(postsPerDay);
      expect(perDay.get(26)).toBeGreaterThanOrEqual(Math.floor(postsPerDay * 0.7));
    }
  });
});

describe('choosing marketplaces', () => {
  it('starts a new item switched on where items are listed automatically', async () => {
    expect((await account(ebay)).posting).toMatchObject({ onForNewItems: true, autoList: true, newItems: 'always', markupPercent: 0, listFromOthers: false, postsPerDay: DEFAULT_POSTING.postsPerDay });
    expect((await account(facebook)).posting).toMatchObject({ onForNewItems: false, autoList: false });
    // What someone chose for one item says nothing about the next one.
    await add({ marketplaces: [{ accountId: ebay, enabled: false }] });
    expect((await account(ebay)).posting.onForNewItems).toBe(true);
    await settings(ebay, { listItems: false });
    expect((await account(ebay)).posting.onForNewItems).toBe(false);
    await settings(ebay, { listItems: true, autoList: false });
    expect((await account(ebay)).posting.onForNewItems).toBe(false);
  });

  it('says what an item still needs', async () => {
    const id = await add({ priceCents: null, status: 'draft' }, false);
    expect((await on(id)).state).toBe('not_for_sale');
    expect((await on(id, facebook)).state).toBe('off');
    await call('PATCH', `/items/${id}`, { status: 'active' });
    expect((await on(id)).state).toBe('needs_price');
    await call('PATCH', `/items/${id}`, { priceCents: 500 });
    expect((await on(id)).state).toBe('needs_photo');
    await photo(id);
    expect((await on(id)).state).toBe('waiting');
    expect((await account(ebay)).posting.waiting).toBe(1);
  });
});

describe('posting', () => {
  it('puts items up one by one over the day, by hand first, at the right price', async () => {
    await settings(ebay, { listFromOthers: true, postsPerDay: 24, markupPercent: 10 });
    await imported(1);
    await imported(2);
    const byHand = await add();
    await imported(3);
    const before = (await account(ebay)).posting;
    expect(before.waiting).toBe(4);
    expect(before.nextAt).not.toBeNull();

    await round();
    await round();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ itemId: byHand, title: 'Wool coat', price: { amountCents: 2200, currency: 'USD' }, quantity: 1 });
    expect((await on(byHand)).state).toBe('listed');
    const listing = await t.db.selectFrom('listing').selectAll().where('account_id', '=', ebay).executeTakeFirstOrThrow();
    expect(listing).toMatchObject({ external_id: 'E1', item_id: byHand, link_state: 'linked', status: 'active', price_cents: 2200 });

    await round(later(0.9));
    expect(posted).toHaveLength(1);
    await round(later(1.1));
    expect(posted[1]).toMatchObject({ title: 'Imported thing 3', price: { amountCents: 3300 } });
    expect((await account(ebay)).posting.waiting).toBe(2);
  });

  it('puts nothing up until someone switches that on, nor after they switch it off', async () => {
    await settings(ebay, { listItems: false, listFromOthers: true });
    await add();
    await round();
    expect(posted).toHaveLength(0);
    expect((await account(ebay)).posting).toMatchObject({ listItems: false, hold: 'off', waiting: 1, nextAt: null });
    await settings(ebay, { listItems: true });
    expect((await account(ebay)).posting).toMatchObject({ hold: 'none' });
    await scheduler.tick();
    await settings(ebay, { listItems: false });
    await round();
    expect(posted).toHaveLength(0);
    expect(await t.db.selectFrom('alert').select('id').execute()).toEqual([]);
  });

  it('waits for the description and photos of an imported item, and says when they never come', async () => {
    await settings(ebay, { listFromOthers: true });
    const id = await imported(1);
    await t.db.updateTable('item').set({ description: '' }).where('id', '=', id).execute();
    // Nothing copies them: the worker can't.
    expect((await on(id)).state).toBe('needs_description');
    expect((await account(ebay)).posting).toMatchObject({ waiting: 0, copying: 0, incomplete: 1 });

    const reader = await seedWorker(s, ['read_details']);
    expect((await on(id)).state).toBe('copying');
    expect((await account(ebay)).posting).toMatchObject({ waiting: 0, copying: 1, incomplete: 0 });
    await round();
    expect(posted).toHaveLength(0);
    // Switched off, or given up on.
    await settings(facebook, { detailsPerDay: 0 });
    expect((await on(id)).state).toBe('needs_description');
    await settings(facebook, { detailsPerDay: 50 });
    await t.db.updateTable('listing').set({ details_tries: 3 }).execute();
    expect((await on(id)).state).toBe('needs_description');
    await t.db.updateTable('listing').set({ details_tries: 0 }).execute();

    // Someone who writes one doesn't have to wait.
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true, description: 'Mine.' }] });
    expect((await on(id)).state).toBe('waiting');
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true, description: null }] });
    expect((await on(id)).state).toBe('copying');

    await t.db.transaction().execute((trx) => s.details.apply(trx, facebook, { details: [{ externalId: 'F1', description: 'Copied.', photoUrls: [] }], unread: [] }));
    expect((await on(id)).state).toBe('waiting');
    await round();
    expect(posted[0]).toMatchObject({ description: 'Copied.' });
    await t.db.deleteFrom('worker').where('id', '=', reader).execute();
  });

  it('asks for a shorter title before it tries', async () => {
    const id = await add({ title: 'x'.repeat(81) });
    expect((await on(id)).state).toBe('needs_title');
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true, title: 'Short' }] });
    expect((await on(id)).state).toBe('waiting');
  });

  it('keeps what was filled in for the marketplace, and sends it along', async () => {
    const details = { categoryId: '63862', categoryName: 'Coats', conditionId: '3000', aspects: { Color: ['Gray'] }, weightOz: 40 };
    const id = await add({ marketplaces: [{ accountId: ebay, enabled: true, details }] });
    // Saving something else leaves it alone.
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true }] });
    expect((await on(id)).details).toEqual(details);
    await round();
    expect(posted[0]).toMatchObject({ details });
  });

  it('uses the text written for a marketplace', async () => {
    const id = await add({ description: 'Warm.', marketplaces: [{ accountId: ebay, enabled: true, title: 'Wool Coat Womens M Grey', description: 'Long.' }] });
    expect(await on(id)).toMatchObject({ ownTitle: 'Wool Coat Womens M Grey', ownDescription: 'Long.' });
    // An app that doesn't know about texts leaves them alone.
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true, priceCents: 2100 }] });
    await round();
    expect(posted[0]).toMatchObject({ title: 'Wool Coat Womens M Grey', description: 'Long.', price: { amountCents: 2100 } });

    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true, title: null, description: null }] });
    expect(await on(id)).toMatchObject({ ownTitle: null, ownDescription: null });
  });

  it('leaves imported items alone until someone agrees to list them', async () => {
    const id = await imported(1);
    // Neither one that sold nor one somebody said no to is waiting for an answer.
    await t.db.updateTable('item').set({ status: 'sold', quantity: 0 }).where('id', '=', await imported(2)).execute();
    await call('PATCH', `/items/${await imported(3)}`, { marketplaces: [{ accountId: ebay, enabled: false }] });
    expect(await on(id)).toMatchObject({ enabled: false, state: 'off' });
    expect((await account(ebay)).posting).toMatchObject({ autoList: true, waiting: 0, fromOthers: 1 });
    expect((await account(facebook)).posting.fromOthers).toBe(0);
    await round();
    expect(posted).toHaveLength(0);
    await settings(ebay, { listFromOthers: true });
    expect(await on(id)).toMatchObject({ enabled: true, state: 'waiting' });
    expect((await account(ebay)).posting).toMatchObject({ waiting: 1, fromOthers: 0 });
    // Switched off and on again, it takes another yes.
    await settings(ebay, { autoList: false });
    expect(await on(id)).toMatchObject({ enabled: false, state: 'off' });
    await settings(ebay, { autoList: true });
    expect((await account(ebay)).posting).toMatchObject({ listFromOthers: false, waiting: 0, fromOthers: 1 });
    await settings(ebay, { listFromOthers: true });
    // A choice for one item beats the setting.
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: false }] });
    await round();
    expect(posted).toHaveLength(0);
  });

  it('never lists something twice', async () => {
    const id = await add();
    // Not before it knows what is up there.
    await t.db.updateTable('marketplace_account').set({ import_finished_at: null }).where('id', '=', ebay).execute();
    await round();
    expect(posted).toHaveLength(0);
    await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date() }).where('id', '=', ebay).execute();
    // Nor while a listing there may be this item.
    const base = { account_id: ebay, marketplace: 'ebay', title: 'Coat, wool', status: 'active' as const };
    await t.db.insertInto('listing').values({ ...base, external_id: 'X1', link_state: 'review', match_candidates: JSON.stringify([{ itemId: id, score: 0.8, reasons: [] }]) }).execute();
    expect((await on(id)).state).toBe('in_review');
    await round();
    expect(posted).toHaveLength(0);
    // Once it has ended there, that was someone's decision.
    await t.db.updateTable('listing').set({ link_state: 'linked', item_id: id, match_candidates: '[]', status: 'ended' }).where('external_id', '=', 'X1').execute();
    expect((await on(id)).state).toBe('was_listed');
    await round();
    expect(posted).toHaveLength(0);
  });

  describe('with the same photo as something else', () => {
    const PRINT = '0f1e2d3c4b5a6978'.repeat(4);
    const showing = (itemId: string, fingerprint = PRINT) => t.db.updateTable('photo').set({ fingerprint }).where('item_id', '=', itemId).execute();

    it('waits until someone says whether two items are one', async () => {
      const mine = await add({ title: 'Grandma quilt' });
      const other = await add({ title: 'Patchwork blanket, queen', priceCents: 6500 });
      await showing(mine);
      await showing(other);
      s.matches.forget();
      expect(await on(mine)).toMatchObject({ enabled: true, state: 'in_review', canListNow: false });
      expect(await on(other)).toMatchObject({ enabled: true, state: 'in_review' });
      expect((await account(ebay)).posting).toMatchObject({ waiting: 0 });
      await round();
      expect(posted).toHaveLength(0);
      // Every item that waits is one Review asks about.
      const { matches } = await call('GET', '/matches');
      expect(matches).toHaveLength(1);
      await call('POST', '/matches/different', { from: { kind: 'item', id: matches[0].from.id }, itemId: matches[0].items[0].id });
      expect((await on(mine)).state).toBe('waiting');
      await round();
      await round(later(24));
      expect(posted.map((p) => p.title).sort()).toEqual(['Grandma quilt', 'Patchwork blanket, queen']);
    });

    it('goes up once when they are one', async () => {
      const mine = await add({ title: 'Grandma quilt' });
      const theirs = await imported(1);
      await showing(mine);
      await showing(theirs);
      await round();
      expect(posted).toHaveLength(0);
      const { matches } = await call('GET', '/matches');
      await call('POST', '/matches/link', { matches: [{ from: { kind: 'item', id: matches[0].from.id }, itemId: matches[0].items[0].id }] });
      await round();
      await round(later(24));
      expect(posted).toHaveLength(1);
    });

    it('waits for a listing under review only on the account it is on', async () => {
      const id = await add({ title: 'Grandma quilt' });
      await showing(id);
      const review = (account_id: string, marketplace: string, external_id: string) =>
        t.db.insertInto('listing').values({ account_id, marketplace, external_id, title: 'Patchwork blanket', status: 'active', link_state: 'review', cover_fingerprint: PRINT }).execute();
      await review(facebook, 'facebook', 'F9');
      expect((await on(id)).state).toBe('waiting');
      await review(ebay, 'ebay', 'E9');
      // The item's page may lag a few seconds behind. What goes up may not.
      expect((await on(id)).state).toBe('waiting');
      await round();
      expect(posted).toHaveLength(0);
      expect((await on(id)).state).toBe('in_review');
    });

    it('does not wait over a stock photo', async () => {
      const ids = [];
      for (let n = 0; n < 5; n++) ids.push(await add({ title: `Phone case, model ${n}` }));
      for (const id of ids) await showing(id);
      expect((await on(ids[0]!)).state).toBe('waiting');
    });

    it('waits for the covers of what is up there, unless someone asked for it', async () => {
      const id = await add({ title: 'Grandma quilt' });
      const theirs = await t.db.insertInto('item').values({ title: 'Patchwork blanket' }).returning('id').executeTakeFirstOrThrow();
      await t.db.insertInto('listing').values({ account_id: ebay, marketplace: 'ebay', external_id: 'E9', title: 'Patchwork blanket', status: 'active', link_state: 'linked', item_id: theirs.id }).execute();
      const cover = await s.queue.enqueue({ type: 'fetch_photo', executor: 'server', itemId: theirs.id, payload: {} });
      expect(cover.created).toBe(true);
      await round();
      expect(posted).toHaveLength(0);
      await call('POST', `/items/${id}/list-now`, { accountId: ebay });
      await round();
      expect(posted).toHaveLength(1);
      // With a photo there already, the rest of them hold nothing up.
      await photo(theirs.id);
      await add({ title: 'Oak chair' });
      await round(later(24));
      expect(posted).toHaveLength(2);
    });
  });

  it('does not repeat a failed post until someone says so', async () => {
    const id = await add();
    answer = () => {
      throw new Error('Pick a category');
    };
    await round();
    expect(await on(id)).toMatchObject({ state: 'failed', error: 'Pick a category' });
    const toFix = async () => (await call('GET', '/items/to-fix')).items;
    expect(await toFix()).toMatchObject([{ id, fixes: [{ kind: 'may_be_up', message: 'Pick a category' }] }]);
    expect(await t.db.selectFrom('alert').select('id').execute()).toEqual([]);
    await round(later(30));
    expect(posted).toHaveLength(1);

    answer = () => ({ externalId: 'E9' });
    const job = await t.db.selectFrom('job').select('id').where('type', '=', 'post_listing').executeTakeFirstOrThrow();
    // It may be up, so someone has to look first.
    expect((await app.inject({ method: 'POST', url: `/api/jobs/${job.id}/retry`, headers })).statusCode).toBe(409);
    await call('POST', `/items/${id}/settle`, { accountId: ebay, isUp: false });
    await call('POST', `/jobs/${job.id}/retry`);
    await round();
    expect((await on(id)).state).toBe('listed');
    expect(await toFix()).toEqual([]);
  });

  it('skips an item that sold before its turn, and takes down one that sold during it', async () => {
    const first = await add();
    await scheduler.tick();
    await call('POST', `/items/${first}/sold`, {});
    await round();
    expect(posted).toHaveLength(0);
    expect(await t.db.selectFrom('alert').select('id').execute()).toEqual([]);

    await t.db.deleteFrom('job').execute();
    const second = await add();
    await scheduler.tick();
    const job = (await s.queue.claim({ executor: 'server', owner: 'test', types: ['post_listing'] }))!;
    await s.jobs.hydratePayload(job);
    await call('POST', `/items/${second}/sold`, {});
    await s.jobs.complete(job, 'test', { externalId: 'E5' }, 'api');
    const down = await t.db.selectFrom('job').select(['type', 'item_id']).where('type', '=', 'delist').execute();
    expect(down).toEqual([{ type: 'delist', item_id: second }]);
  });

  it('gives a browser worker the next job when one is no longer needed', async () => {
    s.registry.registerWorkerMarketplace({ ...facebookDescriptor, jobTypes: ['import_listings', 'post_listing'] });
    const poster = await seedWorker(s, ['post_listing']);
    await settings(facebook, { listItems: true, postHours: { from: 0, to: 0 }, quietHours: null });
    const id = await add({ condition: 'Good', marketplaces: [{ accountId: facebook, enabled: true }] });
    await scheduler.tick();
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'post_listing').execute()).toHaveLength(1);
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: facebook, enabled: false }] });
    const claim = (type: string) =>
      app.inject({ method: 'POST', url: '/api/worker/jobs/claim', headers: { authorization: 'Bearer ovw_worker' }, payload: { capabilities: [{ marketplace: 'facebook', jobTypes: [type] }] } });
    expect((await claim('post_listing')).statusCode).toBe(204);
    expect(await t.db.selectFrom('alert').select('id').execute()).toEqual([]);
    await t.db.deleteFrom('worker').where('id', '=', poster).execute();
  });
});

describe('"List now" where an API posts', () => {
  const listNow = (itemId: string, accountId = ebay) => call('POST', `/items/${itemId}/list-now`, { accountId });
  /** What the server does by itself between two rounds of the scheduler. */
  async function runQueued(): Promise<void> {
    for (;;) {
      const job = await s.queue.claim({ executor: 'server', owner: 'test', types: ['post_listing'] });
      if (!job) return;
      await runner.execute(job);
    }
  }
  const closed = () => ({ from: (new Date().getHours() + 2) % 24, to: (new Date().getHours() + 3) % 24 });

  it('goes up at once: outside the hours, over the daily amount, and one after the other', async () => {
    await settings(ebay, { postsPerDay: 1 });
    const first = await add();
    await round();
    expect(posted).toHaveLength(1);
    await settings(ebay, { postHours: closed() });
    const [a, b, other] = [await add(), await add(), await add()];
    expect(await on(a)).toMatchObject({ state: 'waiting', waitsFor: 'turn', canListNow: true, posting: false });
    await round();
    expect(posted).toHaveLength(1);

    expect(await listNow(b)).toMatchObject({ state: 'waiting', waitsFor: 'next', canListNow: false });
    // The account is busy with the other one.
    expect(await listNow(a)).toMatchObject({ waitsFor: 'next', canListNow: false });
    await listNow(a);
    await runQueued();
    expect(posted.map((p) => p.itemId)).toEqual([first, b, a]);
    expect(await on(a)).toMatchObject({ state: 'listed', canListNow: false, waitsFor: 'none' });
    expect((await on(other)).state).toBe('waiting');
    // They don't count for the day: with two allowed, the next one still goes up on its own.
    await settings(ebay, { postHours: { from: 0, to: 0 }, postsPerDay: 2 });
    await t.db.updateTable('job').set({ created_at: later(-13) as never }).where('item_id', '=', first).execute();
    await round();
    expect(posted.map((p) => p.itemId)).toEqual([first, b, a, other]);
  });

  it('switches the item on where it was off, and never lists twice', async () => {
    const id = await imported(1);
    expect(await on(id)).toMatchObject({ state: 'off', enabled: false, canListNow: true });
    expect(await listNow(id)).toMatchObject({ enabled: true });
    await runQueued();
    await listNow(id);
    await runQueued();
    await round(later(30));
    expect(posted).toHaveLength(1);
    expect((await on(id)).state).toBe('listed');
    // Ended since: OpenVend doesn't put it back.
    await t.db.updateTable('listing').set({ status: 'ended' }).where('account_id', '=', ebay).execute();
    expect(await listNow(id)).toMatchObject({ state: 'was_listed', canListNow: false });
    await round(later(30));
    expect(posted).toHaveLength(1);
  });

  it('says what is in the way, and remembers nothing', async () => {
    const id = await add();
    const blocked = async (waitsFor: string) => {
      expect(await on(id)).toMatchObject({ waitsFor, canListNow: false });
      expect(await listNow(id)).toMatchObject({ waitsFor, canListNow: false });
    };
    await settings(ebay, { listItems: false });
    await blocked('off');
    await settings(ebay, { listItems: true });
    await t.db.updateTable('marketplace_account').set({ import_finished_at: null }).where('id', '=', ebay).execute();
    await blocked('first_import');
    await t.db.updateTable('marketplace_account').set({ import_finished_at: new Date(), status: 'needs_auth' }).where('id', '=', ebay).execute();
    await blocked('disconnected');
    await t.db.updateTable('marketplace_account').set({ status: 'connected' }).where('id', '=', ebay).execute();
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'post_listing').execute()).toEqual([]);
    expect(await on(id)).toMatchObject({ waitsFor: 'turn', canListNow: true });

    // Switching it on shows that a listing there may be this item.
    const other = await imported(1);
    await t.db
      .insertInto('listing')
      .values({ account_id: ebay, marketplace: 'ebay', external_id: 'X', title: 'Alike', status: 'active', link_state: 'review', match_candidates: JSON.stringify([{ itemId: other, score: 0.8, reasons: [] }]) as never })
      .execute();
    expect(await listNow(other)).toMatchObject({ enabled: true, state: 'in_review', canListNow: false });
    const bare = await add({ marketplaces: [{ accountId: ebay, enabled: false }] }, false);
    expect(await listNow(bare)).toMatchObject({ state: 'needs_photo', canListNow: false });
    const draft = await add({ status: 'draft', marketplaces: [{ accountId: ebay, enabled: false }] });
    expect(await listNow(draft)).toMatchObject({ enabled: false, state: 'off', canListNow: false });
    expect(await t.db.selectFrom('job').select('id').where('type', '=', 'post_listing').execute()).toEqual([]);
  });

  it('waits for photos that are still downloading, and forgets when switched off', async () => {
    const id = await add();
    await t.db.insertInto('job').values({ type: 'fetch_photo', executor: 'server', item_id: id, payload: '{}' as never }).execute();
    expect(await listNow(id)).toMatchObject({ waitsFor: 'photos', canListNow: false });
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: false }] });
    await call('PATCH', `/items/${id}`, { marketplaces: [{ accountId: ebay, enabled: true }] });
    expect(await on(id)).toMatchObject({ waitsFor: 'photos', canListNow: true });
    await listNow(id);
    await t.db.deleteFrom('job').where('type', '=', 'fetch_photo').execute();
    await settings(ebay, { postHours: closed() });
    await round();
    expect(posted).toHaveLength(1);
  });
});
