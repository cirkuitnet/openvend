import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Browsers } from '../src/browsers.js';
import type { PageContext } from '../src/marketplaces/adapter.js';
import { MercariAdapter } from '../src/marketplaces/mercari/index.js';
import { warningIn } from '../src/marketplaces/mercari/session.js';
import { type FakeItem, type FakeMercari, fakeMercari } from '../src/marketplaces/mercari/stand-in.js';
import { LiveSignIn } from '../src/sign-in.js';

let mercari: FakeMercari;
let adapter: MercariAdapter;
let browsers: Browsers;
const account = randomUUID();
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;

beforeAll(async () => {
  mercari = await fakeMercari();
  adapter = new MercariAdapter(mercari.origin, 0.01, 'https://www.mercari.com');
  browsers = new Browsers(await mkdtemp(join(tmpdir(), 'ov-mercari-')), {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    chromiumSandbox: false,
  });
});
afterAll(() => mercari.close());
beforeEach(() => {
  mercari.listings = [];
  mercari.pageSize = 2;
  mercari.rendered = false;
  mercari.trouble = null;
  mercari.sortSoldBy = 'updated';
  mercari.silentOn = [];
  mercari.onPage = null;
  mercari.asked.length = 0;
  mercari.asksFirst = false;
  mercari.onDeactivate = null;
  mercari.clicked.length = 0;
  mercari.listed.length = 0;
  mercari.afterList = 'confirmation';
  mercari.listing = 'works';
});

const item = (n: number, more: Partial<FakeItem> = {}): FakeItem => ({ id: `m${n}`, name: `Thing ${n}`, price: 1000 + n, status: 'on_sale', updated: NOW - n * DAY, ...more });
const sold = (n: number, daysAgo: number, more: Partial<FakeItem> = {}): FakeItem =>
  item(n, { status: 'sold_out', updated: NOW - daysAgo * DAY, order: { orderId: `order-${n}`, status: 'done' }, buyer: { id: `9${n}`, name: 'Private Person' }, ...more });
const run = <T>(f: (ctx: PageContext) => Promise<T>) => browsers.use(account, (context) => f({ context, page: context.pages()[0]! }));
const until = async (ok: () => boolean) => {
  const deadline = Date.now() + 15_000;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
};

it('lets a person sign in with email, password and a code, and knows who they are from their own listings', async () => {
  const seen = { live: false, pictures: 0 };
  const signIn: LiveSignIn = new LiveSignIn(
    adapter,
    { live: () => (seen.live = true), picture: () => (seen.pictures++, signIn.ack()), notice() {}, field() {} },
    null,
    { width: 900, height: 640 },
  );
  const giveUp = setTimeout(() => signIn.abort(), 60_000);
  const done = browsers.use(account, (c) => signIn.run(c));
  await until(() => seen.live && seen.pictures > 0);
  const type = async (text: string) => {
    signIn.input({ type: 'text', text });
    signIn.input({ type: 'key', key: 'Enter', modifiers: [] });
    await new Promise((r) => setTimeout(r, 1500));
  };
  // The email field has the cursor.
  signIn.input({ type: 'text', text: 'robin@example.com' });
  signIn.input({ type: 'key', key: 'Tab', modifiers: [] });
  await type('a password');
  await type('123456');
  expect(await done).toBe('700123');
  clearTimeout(giveUp);
});

it('finds the seller from any page of the site, by opening their listings', async () => {
  const user = await run(async (ctx) => {
    await ctx.page.goto(`${mercari.origin}/`);
    for (let i = 0; i < 100; i++) {
      const now = await adapter.signedInUser(ctx);
      if (now) return now;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  });
  expect(user).toBe('700123');
});

describe('import', () => {
  it('reads what is for sale page by page, and says that it is all of it', async () => {
    mercari.listings = [1, 2, 3, 4, 5].map((n) => item(n));
    mercari.listings.push(item(6, { status: 'stop' }), sold(7, 1));
    const result = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }));
    expect(result).toMatchObject({ complete: true, confirmed: true, reachedEnd: true, scanned: 5 });
    expect(result.listings.map((l) => l.externalId)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(result.listings[0]).toEqual({
      externalId: 'm1',
      url: 'https://www.mercari.com/us/item/m1/',
      status: 'active',
      title: 'Thing 1',
      price: { amountCents: 1001, currency: 'USD' },
      quantity: 1,
      photoUrls: ['https://u-mercari-images.mercdn.net/photos/m1_1.jpg'],
      position: 1,
    });
    // The page asked, not the worker: nothing went out without the page's own token.
    expect(mercari.asked).toEqual(['on_sale 1', 'on_sale 2', 'on_sale 3']);
    expect(mercari.refused).toBe(0);
  });

  it('looks among the inactive ones for a listing that is no longer for sale, and never calls one sold', async () => {
    mercari.listings = [item(1), item(2, { status: 'stop' }), sold(3, 0)];
    const result = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: ['m1', 'm2', 'm3'], unsoldOnly: true, activeExternalIds: ['m1', 'm2', 'm3'] }));
    expect(result.listings.map((l) => [l.externalId, l.status])).toEqual([
      ['m1', 'active'],
      ['m2', 'ended'],
    ]);
    expect(result.complete).toBe(true);
    expect(mercari.asked).toEqual(['on_sale 1', 'stop 1']);
  });

  it('reads a list that came with the page', async () => {
    mercari.rendered = true;
    mercari.pageSize = 20;
    mercari.listings = [item(1), item(2)];
    const result = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }));
    expect(result.listings.map((l) => l.title)).toEqual(['Thing 1', 'Thing 2']);
    expect(result.complete).toBe(true);
  });

  it('reports an empty list as one, and leaves it to a second look to believe it', async () => {
    expect(await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }))).toEqual({ listings: [], scanned: 0, reachedEnd: true, confirmed: false, complete: true });
  });

  it("doesn't vouch for a list that changed while it was read, or that Mercari didn't count", async () => {
    mercari.listings = [1, 2, 3].map((n) => item(n));
    // One sells between two pages: the rest moves up, and one is never seen.
    mercari.onPage = (_, page) => void (page === 2 && mercari.listings.shift());
    const moved = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }));
    expect(moved).toMatchObject({ complete: false, confirmed: false, reachedEnd: true });

    mercari.onPage = null;
    mercari.listings = [1, 2, 3].map((n) => item(n));
    mercari.silentOn = ['totalCount'];
    const uncounted = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }));
    expect(uncounted.listings).toHaveLength(3);
    expect(uncounted).toMatchObject({ complete: false, confirmed: false });
  });

  it('stops at the number of listings asked for', async () => {
    mercari.listings = [1, 2, 3, 4, 5].map((n) => item(n));
    const result = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [], maxListings: 4 }));
    expect(result).toMatchObject({ complete: false, reachedEnd: false, scanned: 4 });
  });

  it('saves what it read when Mercari objects halfway', async () => {
    mercari.listings = [1, 2, 3, 4].map((n) => item(n));
    mercari.onPage = () => void (mercari.trouble = 'slow down');
    const saved: string[] = [];
    const report: PageContext['report'] = async (listings) => (saved.push(...listings.map((l) => l.externalId)), true);
    await expect(run((ctx) => adapter.importListings({ ...ctx, report }, { accountId: account, knownExternalIds: [] }))).rejects.toMatchObject({ code: 'rate_limited' });
    expect(saved).toEqual(['m1', 'm2']);
  });
});

describe('sales', () => {
  const check = (since: number, max?: number) =>
    run((ctx) => adapter.checkSales(ctx, { accountId: account, since: new Date(since * 1000).toISOString(), activeExternalIds: [], ...(max ? { maxListings: max } : {}) }));

  it('reports each order once, with its number and price and nothing about the buyer', async () => {
    mercari.listings = [
      item(1),
      item(2, { status: 'trading', updated: NOW - 60, order: { orderId: 'order-2', status: 'wait_shipping' }, buyer: { id: 'B77X', name: 'Private Person' } }),
      sold(3, 1, { price: 2465 }),
      sold(4, 40),
    ];
    const result = await check(NOW - 7 * DAY);
    expect(result.sales).toEqual([
      { externalListingId: 'm2', orderId: 'order-2', lineId: 'order-2', quantity: 1, price: { amountCents: 1002, currency: 'USD' }, soldAt: new Date((NOW - 60) * 1000).toISOString(), cancelled: false },
      { externalListingId: 'm3', orderId: 'order-3', lineId: 'order-3', quantity: 1, price: { amountCents: 2465, currency: 'USD' }, soldAt: new Date((NOW - DAY) * 1000).toISOString(), cancelled: false },
    ]);
    expect(result.statusUpdates).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/Private|buyer|B77X/);
    expect(mercari.refused).toBe(0);
  });

  it('stops at orders older than the last look, where the newest change comes first', async () => {
    mercari.listings = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => sold(n, n));
    const result = await check(NOW - 1.5 * DAY);
    expect(result.sales!.map((s) => s.orderId)).toEqual(['order-1']);
    expect(mercari.asked).toEqual(['trading 1', 'sold_out 1', 'sold_out 2']);
  });

  it('reads on when the list is sorted another way', async () => {
    mercari.sortSoldBy = 'created';
    // Listed long ago, sold today: the last one in the list.
    mercari.listings = [...[1, 2, 3, 4].map((n) => sold(n, 30 + n)), sold(5, 0)];
    const result = await check(NOW - DAY);
    expect(result.sales!.map((s) => s.orderId)).toEqual(['order-5']);
    expect(mercari.asked.filter((a) => a.startsWith('sold_out'))).toHaveLength(3);
  });

  it('reports an order that is under way however long ago its listing changed', async () => {
    mercari.listings = [item(1, { status: 'trading', updated: NOW - 90 * DAY, order: { orderId: 'order-1', status: 'wait_shipping' } })];
    expect((await check(NOW - DAY)).sales!.map((s) => s.orderId)).toEqual(['order-1']);
  });

  it("starts the next look where this one did when it couldn't read every order", async () => {
    mercari.sortSoldBy = 'created';
    mercari.listings = [1, 2, 3, 4, 5, 6].map((n) => sold(n, 40));
    const since = new Date((NOW - DAY) * 1000).toISOString();
    expect((await check(NOW - DAY, 4)).checkedUntil).toBe(since);
    expect((await check(NOW - DAY, 40)).checkedUntil).not.toBe(since);
  });

  it('reports a cancelled order as cancelled, and one without a number under its listing', async () => {
    mercari.listings = [sold(1, 0, { order: { orderId: 'order-1', status: 'cancel_request' } }), sold(2, 0)];
    mercari.silentOn = [];
    expect((await check(NOW - DAY)).sales!.map((s) => [s.orderId, s.cancelled])).toEqual([
      ['order-1', true],
      ['order-2', false],
    ]);
    mercari.silentOn = ['activeOrder'];
    expect((await check(NOW - DAY)).sales!.map((s) => s.orderId)).toEqual(['m1', 'm2']);
  });
});

describe('taking a listing down', () => {
  const down = (id = 'm1', acting?: () => void) =>
    run((ctx) => adapter.delist({ ...ctx, ...(acting ? { acting } : {}) }, { accountId: account, listingId: randomUUID(), externalId: id, reason: 'sold_elsewhere' }));

  it('deactivates it, and nothing else', async () => {
    mercari.listings = [item(1), item(2)];
    let acted = 0;
    expect(await down('m1', () => acted++)).toMatchObject({ outcome: 'ended' });
    expect(mercari.clicked).toEqual(['Deactivate m1']);
    expect(mercari.listings.map((l) => l.status)).toEqual(['stop', 'on_sale']);
    expect(acted).toBe(1);
  });

  it('says yes when Mercari asks whether it is sure', async () => {
    mercari.listings = [item(1)];
    mercari.asksFirst = true;
    expect(await down()).toMatchObject({ outcome: 'ended' });
    expect(mercari.listings[0]!.status).toBe('stop');
  });

  it('leaves a listing alone that is already inactive, and never activates it', async () => {
    mercari.listings = [item(1, { status: 'stop' })];
    let acted = 0;
    expect(await down('m1', () => acted++)).toMatchObject({ outcome: 'already_ended' });
    expect(mercari.clicked).toEqual([]);
    expect(acted).toBe(0);
  });

  it('says so when it has a buyer, before or in the moment of the click', async () => {
    mercari.listings = [sold(1, 0)];
    expect(await down()).toMatchObject({ outcome: 'sold' });
    expect(mercari.clicked).toEqual([]);

    mercari.listings = [item(2)];
    mercari.onDeactivate = (l) => (Object.assign(l, sold(2, 0)), false);
    expect(await down('m2')).toMatchObject({ outcome: 'sold' });
  });

  it("doesn't call it down when Mercari still shows it for sale", async () => {
    mercari.listings = [item(1)];
    mercari.onDeactivate = () => false;
    await expect(down()).rejects.toMatchObject({ code: 'transient' });
    expect(mercari.listings[0]!.status).toBe('on_sale');
  });

  it("doesn't call a listing gone that Mercari doesn't show", async () => {
    mercari.listings = [item(1)];
    await expect(down('m404')).rejects.toMatchObject({ code: 'transient' });
    expect(mercari.clicked).toEqual([]);
  });

  it('stops at a warning without clicking', async () => {
    mercari.listings = [item(1)];
    mercari.trouble = 'limited';
    await expect(down()).rejects.toMatchObject({ code: 'checkpoint' });
    expect(mercari.clicked).toEqual([]);
  });
});

describe('copying what a listing says on its own page', () => {
  const read = (ids: string[], ctx: Partial<PageContext> = {}) => run((c) => adapter.readDetails({ ...c, ...ctx }, { accountId: account, externalIds: ids }));

  it('reads the description, condition, brand, size, category and every photo, and nothing about people', async () => {
    mercari.listings = [item(1, { detail: { description: 'Light purple tennis skirt.\nWorn twice.', condition: 'Like new', size: 'L (12-14)', brand: 'CRZ YOGA' } }), sold(2, 1)];
    const { details, unread } = await read(['m1', 'm2']);
    expect(unread).toEqual([]);
    expect(details[0]).toEqual({
      externalId: 'm1',
      description: 'Light purple tennis skirt.\nWorn twice.',
      condition: 'Like new',
      brand: 'CRZ YOGA',
      size: 'L (12-14)',
      category: 'Women > Athletic apparel > Athletic Skirts',
      categoryId: '1975',
      photoUrls: ['https://u-mercari-images.mercdn.net/photos/m1_1.jpg', 'https://u-mercari-images.mercdn.net/photos/m1_2.jpg'],
      listedAt: new Date((NOW - 2 * DAY) * 1000).toISOString(),
      attributes: { 'Shipping paid by': 'Seller', 'Shipping weight': '0.5 lb' },
    });
    // "No brand" is no brand, and the buyer of a sold one stays on Mercari's page.
    expect(details[1]).not.toHaveProperty('brand');
    expect(JSON.stringify(details)).not.toMatch(/Private Person|92/);
    expect(mercari.clicked).toEqual([]);
  });

  it('hands them over one by one, and leaves out a page that says nothing', async () => {
    mercari.listings = [item(1), item(2, { detail: null }), item(3)];
    const saved: string[][] = [];
    const { details, unread } = await read(['m1', 'm2', 'm3'], { reportDetails: async (d, u) => (saved.push([...d.map((x) => x.externalId), ...u.map((x) => `not ${x}`)]), true) });
    expect(saved).toEqual([['m1'], ['not m2'], ['m3']]);
    expect([details, unread]).toEqual([[], []]);
  });

  it("stops when Mercari's pages say nothing at all", async () => {
    mercari.listings = [1, 2, 3, 4].map((n) => item(n, { detail: null }));
    await expect(read(['m1', 'm2', 'm3', 'm4'])).rejects.toMatchObject({ code: 'error' });
  });
});

describe('putting an item up', () => {
  // The smallest JPEG there is: the form only counts them.
  const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=', 'base64');
  const SIZES = ['XS (0-2)', 'S (4-6)', 'M (8-10)', 'L (12-14)', 'One Size'];
  const skirt = (more: object = {}) => ({
    accountId: account,
    itemId: randomUUID(),
    title: 'CRZ YOGA tennis skirt, purple',
    description: 'Light purple tennis skirt with built-in shorts.\nWorn twice, no flaws.',
    price: { amountCents: 2450, currency: 'USD' },
    quantity: 1,
    photoIds: [randomUUID(), randomUUID()],
    details: { categoryId: 'Women > Athletic apparel', conditionId: 'Like new', aspects: { Brand: ['crz yoga'], Size: ['L'] } },
    ...more,
  });
  const put = (post: ReturnType<typeof skirt>, said = { publishing: 0 }) =>
    run((ctx) => adapter.postListing({ ...ctx, photo: async () => JPEG, publishing: async () => void said.publishing++ }, post));

  it('fills in the form as Mercari has it, lists, and says which listing is the new one', async () => {
    mercari.listings = [item(1), item(2)];
    const said = { publishing: 0 };
    const result = await put(skirt(), said);
    expect(mercari.listed).toEqual([
      {
        photos: '2',
        sellName: 'CRZ YOGA tennis skirt, purple',
        sellDescription: 'Light purple tennis skirt with built-in shorts.\r\nWorn twice, no flaws.',
        category: 'Women > Athletic apparel',
        brand: 'CRZ YOGA',
        condition: 'Like new',
        size: 'L (12-14)',
        freeShipping: 'yes',
        delivery: 'label',
        sellPrice: '24.50',
        smart: 'off',
      },
    ]);
    expect(said.publishing).toBe(1);
    expect(mercari.listings).toHaveLength(3);
    expect(result).toEqual({
      externalId: mercari.listings[0]!.id,
      url: `https://www.mercari.com/us/item/${mercari.listings[0]!.id}/`,
      offers: { field: 'Size', categoryId: 'Women > Athletic apparel', options: SIZES },
    });
  });

  it('finds the new listing among the others when Mercari goes back to the list, and ships as the account says', async () => {
    mercari.listings = [item(1)];
    mercari.afterList = 'list';
    const lamp = skirt({ title: 'Brass lamp', details: { categoryId: 'Home > Home decor', conditionId: 'Good', aspects: { Brand: ['A brand nobody knows'] } }, settings: { freeShipping: false, ownLabel: true } });
    const result = await put(lamp);
    expect(mercari.listed[0]).toMatchObject({ sellName: 'Brass lamp', category: 'Home > Home decor', brand: '-1', size: '', smart: 'off', freeShipping: 'yes', delivery: 'own' });
    expect(result).toMatchObject({ externalId: mercari.listings[0]!.id, offers: { categoryId: 'Home > Home decor', options: [] } });

    const vase = skirt({ title: 'Blue vase', details: { categoryId: 'Home > Home decor', conditionId: 'Good' }, settings: { freeShipping: false } });
    await put(vase);
    expect(mercari.listed[1]).toMatchObject({ sellName: 'Blue vase', freeShipping: 'no', delivery: 'label' });
  });

  it("doesn't list twice what is already up under that title", async () => {
    mercari.listings = [item(1, { name: 'crz yoga  Tennis skirt, purple' })];
    const said = { publishing: 0 };
    await expect(put(skirt(), said)).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('already') });
    expect([mercari.listed, said.publishing]).toEqual([[], 0]);
  });

  it('asks for a size Mercari has, a category, a condition and a price it takes, before anything is sent', async () => {
    const said = { publishing: 0 };
    const wrong = (details: object, more: object = {}) => put(skirt({ details, ...more }), said);
    await expect(wrong({ categoryId: 'Women > Dresses', conditionId: 'Good', aspects: { Size: ['34x30'] } })).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('Choose one of: XS (0-2), S (4-6)'),
      options: { needsDetails: true, offers: { field: 'Size', categoryId: 'Women > Dresses', options: SIZES } },
    });
    await expect(wrong({ conditionId: 'Good' })).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('category') });
    await expect(wrong({ categoryId: 'Home > Bedding' })).rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('condition') });
    await expect(wrong({ categoryId: 'Home > Bedding', conditionId: 'Good' }, { price: { amountCents: 250_000, currency: 'USD' } })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(wrong({ categoryId: 'Home > Bedding', conditionId: 'Good' }, { description: 'Nice skirt.' })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(wrong({ categoryId: 'Home > Furniture', conditionId: 'Good' })).rejects.toMatchObject({ code: 'error' });
    expect([mercari.listed, said.publishing]).toEqual([[], 0]);
  });

  it('looks at everything once more before the click, and stops when something changed', async () => {
    mercari.listing = 'fickle';
    const said = { publishing: 0 };
    await expect(put(skirt({ title: 'Wool blanket', details: { categoryId: 'Home > Bedding', conditionId: 'Good' } }), said)).rejects.toMatchObject({
      code: 'error',
      message: expect.stringContaining('condition'),
    });
    expect([mercari.listed, said.publishing]).toEqual([[], 0]);
  });

  it('leaves out a brand and a size someone emptied', async () => {
    await put(skirt({ title: 'Plain quilt', brand: 'Nike', details: { categoryId: 'Home > Bedding', conditionId: 'Good', aspects: { Brand: [] } } }));
    expect(mercari.listed[0]).toMatchObject({ sellName: 'Plain quilt', category: 'Home > Bedding', brand: '-1' });
  });

  it('says so when Mercari wants a card on the account first', async () => {
    mercari.listing = 'card';
    await expect(put(skirt())).rejects.toMatchObject({ code: 'error', message: expect.stringContaining('card'), options: { accountUrl: expect.stringContaining('/sell/'), notUp: true } });
    expect(mercari.listed).toEqual([]);
  }, 120_000);

  it("knows the new listing from its own page too, when that is where Mercari goes", async () => {
    mercari.afterList = 'item';
    const result = await put(skirt({ title: 'Green vase', details: { categoryId: 'Home > Home decor', conditionId: 'Good' } }));
    expect(result.externalId).toBe(mercari.listings[0]!.id);
  }, 120_000);

  it("passes on Mercari's own words when a window it doesn't know stops the listing", async () => {
    mercari.listing = 'window';
    await expect(put(skirt())).rejects.toMatchObject({ code: 'error', message: expect.stringContaining('It says: Please confirm your address before listing.') });
    expect(mercari.listed).toEqual([]);
  }, 180_000);

  it("says so when it clicked List and the listing doesn't show up", async () => {
    mercari.listing = 'refuse';
    const said = { publishing: 0 };
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    await expect(put(skirt(), said)).rejects.toMatchObject({ code: 'error', message: expect.stringContaining('Clicked List') }).finally(() => spy.mockRestore());
    expect(said.publishing).toBe(1);
    // What was on the page afterwards is in the log, a window that stays put on the screen too.
    expect(lines.filter((l) => l.includes('mercari new listing')).at(-1)).toContain('ListingTemplatesEducationDialog');
  }, 120_000);
});

describe('when Mercari wants a person', () => {
  const read = () => run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }));

  it('stops at a security check, a warning, or "too many requests"', async () => {
    mercari.listings = [item(1)];
    mercari.trouble = 'check';
    await expect(read()).rejects.toMatchObject({ code: 'checkpoint' });
    mercari.trouble = 'limited';
    await expect(read()).rejects.toMatchObject({ code: 'checkpoint', message: expect.stringContaining('your account has been limited') });
    mercari.trouble = 'slow down';
    await expect(read()).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it("isn't stopped by a listing with those words in its title", async () => {
    mercari.listings = [item(1, { name: 'Poster: Your account has been limited' })];
    expect((await read()).listings).toHaveLength(1);
    expect(warningIn('Poster: Your account has been limited\nYour account has been limited.', ['Poster: Your account has been limited'])).toBe('your account has been limited');
  });

  it('says so when the account is signed out', async () => {
    mercari.signOut();
    await expect(read()).rejects.toMatchObject({ code: 'auth_required' });
    expect(await run((ctx) => adapter.signedInUser(ctx))).toBeNull();
  });
});

it("keeps Mercari's cookies and no one else's", () => {
  const real = new MercariAdapter();
  expect(['www.mercari.com', '.mercari.com', 'mercari.com'].map((d) => real.keepsCookie(d))).toEqual([true, true, true]);
  expect(['.google.com', 'accounts.google.com', 'notmercari.com', 'mercari.com.example.org'].map((d) => real.keepsCookie(d))).toEqual([false, false, false, false]);
});
