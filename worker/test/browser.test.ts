import { randomUUID } from 'node:crypto';
import { mkdtemp, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Browsers } from '../src/browsers.js';
import type { Config } from '../src/config.js';
import { JobLoop } from '../src/jobs.js';
import type { BrowserAdapter, PageContext } from '../src/marketplaces/adapter.js';
import { FacebookAdapter } from '../src/marketplaces/facebook/index.js';
import { LiveSignIn } from '../src/sign-in.js';
import { type FakeFacebook, fakeFacebook, newForm, renewal } from '../src/marketplaces/facebook/stand-in.js';

let fb: FakeFacebook;
let adapter: FacebookAdapter;
let browsers: Browsers;
let profiles: string;

beforeAll(async () => {
  fb = await fakeFacebook();
  adapter = new FacebookAdapter(fb.origin, 0.01);
  profiles = await mkdtemp(join(tmpdir(), 'ov-profiles-'));
  browsers = new Browsers(profiles, {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    // Containers and CI runners rarely allow Chrome's sandbox; the worker image does.
    chromiumSandbox: false,
  });
});
afterAll(() => fb.close());
beforeEach(() => {
  fb.posted.length = 0;
  fb.listings = [];
  fb.emptyText = true;
  fb.user = '1000123';
  fb.onMore = null;
  fb.scrollsInside = fb.saysMore = false;
  fb.active = undefined;
  fb.inactive = [];
  fb.stuck = null;
  fb.filters = true;
  fb.onSold = fb.onRenew = null;
  fb.itemButton = true;
  fb.buttonAfterMs = 0;
  fb.renewed.length = fb.relisted.length = 0;
  fb.sellingPage = null;
  fb.details = {};
  fb.opened.length = fb.published.length = 0;
  fb.form = newForm();
  fb.asked.length = fb.clicked.length = fb.answers.length = 0;
});

const until = async (ok: () => boolean) => {
  const deadline = Date.now() + 15_000;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** Signs in the way the web app does: watch pictures, send mouse and keyboard. */
function person(expectedUser: string | null = null) {
  const seen = { live: false, pictures: 0, size: [0, 0], jpeg: Buffer.alloc(0) as Buffer, notice: null as string | null, fields: [] as string[] };
  const signIn: LiveSignIn = new LiveSignIn(
    adapter,
    {
      live: () => (seen.live = true),
      picture: (w, h, jpeg) => {
        seen.pictures++;
        seen.size = [w, h];
        seen.jpeg = jpeg;
        signIn.ack();
      },
      notice: (m) => (seen.notice = m),
      field: (f, clicked) => seen.fields.push(clicked ? `${f} clicked` : `${f}`),
    },
    expectedUser,
    { width: 900, height: 640 },
  );
  const text = (t: string) => signIn.input({ type: 'text', text: t });
  const key = (k: 'Tab' | 'Enter') => signIn.input({ type: 'key', key: k, modifiers: [] });
  return {
    seen,
    signIn,
    async logIn() {
      await until(() => seen.live && seen.pictures > 0);
      const posts = fb.posted.length;
      // Click into the email field like a person: padding 40, heading, then the form.
      for (const action of ['move', 'down', 'up'] as const) signIn.input({ type: 'mouse', action, x: 150, y: 150, clickCount: 1 });
      text('robin@example.com');
      key('Tab');
      text('pässword €1');
      key('Enter');
      await until(() => fb.posted.length === posts + 1);
      await new Promise((r) => setTimeout(r, 1500));
      text('123456');
      key('Enter');
    },
  };
}

it('shows the login page, passes input on, and notices the sign-in; jobs then reuse it', async () => {
  const account = randomUUID();
  const p = person();
  const done = browsers.use(account, (c) => p.signIn.run(c));
  await p.logIn();
  expect(await done).toBe('1000123');
  expect(fb.posted).toEqual([{ email: 'robin@example.com', pass: 'pässword €1' }, { code: '123456' }]);
  // What a phone needs to know to bring up its keyboard.
  expect(p.seen.fields).toContain('username clicked');
  expect(p.seen.fields.some((f) => f.startsWith('password'))).toBe(true);
  expect(p.seen.fields.some((f) => f.startsWith('text'))).toBe(true);
  expect(p.seen.jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  // The window took the size asked for.
  expect(p.seen.size[0]).toBeCloseTo(900, -1);
  expect(p.seen.size[1]).toBeCloseTo(640, -1);

  expect(await browsers.profiles()).toEqual([account]);
  // A killed container leaves a lock naming its old host; the profile must still open.
  await symlink('old-container-7', join(profiles, account, 'SingletonLock'));

  fb.listings = [
    { id: '11', marketplace_listing_title: 'Wool blanket', is_sold: false, is_live: true, listing_price: { amount: '65.00', currency: 'USD' } },
    { id: '12', marketplace_listing_title: 'Pitcher', is_sold: true, formatted_price: { text: '$1,030' } },
  ];
  const run = <T>(f: (ctx: { context: never; page: never }) => Promise<T>) =>
    browsers.use(account, (context) => f({ context: context as never, page: context.pages()[0] as never }));
  const imported = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }));
  expect(imported).toMatchObject({
    complete: false,
    listings: [
      { externalId: '11', status: 'active', title: 'Wool blanket', price: { amountCents: 6500, currency: 'USD' } },
      { externalId: '12', status: 'sold', price: { amountCents: 103_000, currency: 'USD' } },
    ],
  });
  const sales = await run((ctx) =>
    adapter.checkSales(ctx, { accountId: account, since: new Date().toISOString(), activeExternalIds: ['12', '99'] }),
  );
  expect(sales.statusUpdates).toEqual([{ externalId: '12', status: 'sold' }]);

  // No listings is an answer; a page we can't read is not.
  fb.listings = [];
  expect(await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }))).toEqual({ listings: [], scanned: 0, reachedEnd: true, confirmed: true, complete: true });
  fb.emptyText = false;
  await expect(run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }))).rejects.toMatchObject({ code: 'error' });

  await browsers.forget(account);
  expect(await browsers.profiles()).toEqual([]);
  await expect(run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }))).rejects.toMatchObject({ code: 'auth_required' });
});

describe('an account with many listings', () => {
  const account = randomUUID();
  const titles = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => String(from + i + 1));
  const run = <T>(f: (ctx: PageContext) => Promise<T>) =>
    browsers.use(account, async (context) => {
      await context.addCookies([
        { name: 'c_user', value: '1000123', url: fb.origin },
        { name: 'xs', value: 'secret', url: fb.origin },
      ]);
      return f({ context, page: context.pages()[0]! });
    });
  const importing = (extra: Partial<PageContext>, maxListings?: number) =>
    run((ctx) => adapter.importListings({ ...ctx, ...extra }, { accountId: account, knownExternalIds: [], ...(maxListings ? { maxListings } : {}) }));

  beforeEach(() => {
    fb.listings = titles(0, 400).map((id) => ({ id, marketplace_listing_title: `Thing ${id}`, is_sold: id === '390', is_live: true }));
  });

  it('stops at the limit, saving on the way, and reads to the end without one', async () => {
    const saved = new Set<string>();
    let refuse = true;
    const report: PageContext['report'] = async (part) => {
      // A save that fails is made up for by the next one.
      if (refuse) return (refuse = false);
      for (const l of part) saved.add(l.externalId);
      return true;
    };
    const part = await importing({ report }, 300);
    expect(part).toMatchObject({ reachedEnd: false, complete: false });
    expect(part.scanned).toBeGreaterThanOrEqual(300);
    expect(part.scanned).toBeLessThanOrEqual(340);
    expect(saved.size).toBeGreaterThan(0);
    for (const l of part.listings) saved.add(l.externalId);
    expect([...saved].sort()).toEqual(titles(0, part.scanned!).sort());

    const all = await importing({});
    expect(all).toMatchObject({ scanned: 400, reachedEnd: true, complete: false });
  });

  it('reads a list that scrolls inside the page', async () => {
    fb.scrollsInside = true;
    expect(await importing({})).toMatchObject({ scanned: 400, reachedEnd: true });
  });

  it.each([false, true])('never takes a list that stopped loading for all of it (inside the page: %s)', async (inside) => {
    fb.scrollsInside = inside;
    fb.saysMore = true;
    expect(await importing({})).toMatchObject({ scanned: 400, reachedEnd: true });
    fb.onMore = (from) => (from >= 60 ? '{}' : undefined);
    const saved = new Set<string>();
    const report: PageContext['report'] = async (part) => {
      for (const l of part) saved.add(l.externalId);
      return true;
    };
    await expect(importing({ report })).rejects.toMatchObject({ code: 'transient', message: expect.stringContaining('after the first 60') });
    expect(saved.size).toBe(60);
    // Nor for a check of everything, unless it found a sale.
    fb.filters = false;
    const check = (ids: string[]) =>
      run((ctx) => adapter.checkSales(ctx, { accountId: account, since: new Date().toISOString(), activeExternalIds: ids }));
    await expect(check(['390'])).rejects.toMatchObject({ code: 'transient' });
    fb.listings[4]!.is_sold = true;
    expect((await check(['5', '390'])).statusUpdates).toEqual([{ externalId: '5', status: 'sold' }]);
  });

  it('takes a list for all of it only when Facebook says so, or counts as many', async () => {
    fb.listings = fb.listings.slice(0, 60);
    fb.active = null;
    expect(await importing({})).toMatchObject({ scanned: 60, reachedEnd: true, confirmed: false });
    // "More than 20" is no proof.
    fb.active = 21;
    expect(await importing({})).toMatchObject({ scanned: 60, confirmed: false });
    // Neither is a number that can't be right.
    fb.active = 12;
    expect(await importing({})).toMatchObject({ scanned: 60, confirmed: false });
    fb.listings = fb.listings.slice(0, 12);
    expect(await importing({})).toMatchObject({ scanned: 12, confirmed: true });
    fb.listings = titles(0, 60).map((id) => ({ id, marketplace_listing_title: `Thing ${id}`, is_sold: false }));
    // Far fewer than it says proves that there are more.
    fb.active = 100;
    await expect(importing({})).rejects.toMatchObject({ code: 'transient', message: expect.stringContaining('after the first 60') });
    fb.active = null;
    fb.saysMore = true;
    expect(await importing({})).toMatchObject({ scanned: 60, confirmed: true });
  });

  it('hands over the photos the page shows, of new listings that were saved', async () => {
    fb.listings = titles(0, 40).map((id) => ({
      id,
      marketplace_listing_title: `Thing ${id}`,
      is_sold: false,
      is_live: true,
      primary_listing_photo: { image: { uri: `${fb.origin}/photo/${id}` } },
    }));
    const saved = new Set<string>();
    const covers = new Map<string, Buffer>();
    const places = new Map<string, number | undefined>();
    await run((ctx) =>
      adapter.importListings(
        {
          ...ctx,
          report: async (part) => {
            for (const l of part) (saved.add(l.externalId), places.set(l.externalId, l.position));
            return true;
          },
          reportCovers: async (some) => {
            for (const c of some) {
              expect(saved).toContain(c.externalId);
              expect(c.url).toBe(`${fb.origin}/photo/${c.externalId}`);
              expect(covers.has(c.externalId)).toBe(false);
              covers.set(c.externalId, c.body);
            }
            return true;
          },
        },
        { accountId: account, knownExternalIds: ['3'] },
      ),
    );
    expect(covers.size).toBeGreaterThan(30);
    expect(covers.has('3')).toBe(false);
    expect(covers.get('1')!.subarray(1, 4).toString()).toBe('PNG');
    // In the order of the list, the newest first.
    expect([1, 2, 40].map((n) => places.get(String(n)))).toEqual([1, 2, 40]);
  });

  it('leaves out what is not for sale, and says how many there will be', async () => {
    fb.listings = titles(0, 70).map((id) => ({ id, marketplace_listing_title: `Thing ${id}`, is_sold: Number(id) > 50, is_pending: id === '7', is_live: true }));
    fb.saysMore = true;
    const unsold = (extra: Partial<PageContext> = {}) =>
      run((ctx) => adapter.importListings({ ...ctx, ...extra }, { accountId: account, knownExternalIds: [], unsoldOnly: true }));
    const expected = new Set<number | null | undefined>();
    const saved = new Set<string>();
    const pending = new Set<string>();
    const result = await unsold({
      report: async (part, _, total) => {
        expected.add(total);
        for (const l of part) if (l.pending) pending.add(l.externalId);
        for (const l of part) saved.add(l.externalId);
        return true;
      },
    });
    for (const l of result.listings) {
      saved.add(l.externalId);
      if (l.pending) pending.add(l.externalId);
    }
    expect([...pending]).toEqual(['7']);
    expect(result).toMatchObject({ scanned: 50, confirmed: true, complete: false });
    expect([...saved].sort()).toEqual(titles(0, 50).sort());
    // More than Facebook counts to.
    expect([...expected].every((n) => n === null)).toBe(true);

    // The pending ones stop loading while there are more. The big list being whole doesn't change that.
    fb.stuck = 'PENDING';
    fb.active = 21;
    expect(await unsold()).toMatchObject({ scanned: 50, reachedEnd: true, confirmed: false });
    fb.stuck = null;
    fb.active = undefined;

    // Facebook may stop taking notice of the filter.
    fb.filters = false;
    expect(await unsold()).toMatchObject({ scanned: 70, reachedEnd: true });
    // Nothing for sale.
    fb.filters = true;
    fb.listings = fb.listings.slice(50);
    // Never "complete": what was up may have sold.
    expect(await unsold()).toMatchObject({ scanned: 0, confirmed: true, complete: false });
    fb.active = null;
    expect(await unsold()).toMatchObject({ scanned: 0, confirmed: false, complete: false });
    fb.active = 40;
    await expect(unsold()).rejects.toMatchObject({ code: 'transient' });
    // In the end, someone has to say.
    expect(await unsold({ lastTry: true })).toMatchObject({ scanned: 0, reachedEnd: true, confirmed: false });
  });

  it('looks for listings that are no longer for sale among the sold ones, as far as needed', async () => {
    fb.listings = titles(0, 90).map((id) => ({ id, marketplace_listing_title: `Thing ${id}`, is_sold: Number(id) > 30, is_live: true }));
    fb.saysMore = true;
    const opened: string[] = [];
    const importing = (activeExternalIds: string[]) =>
      run((ctx) => {
        opened.length = 0;
        ctx.page.on('framenavigated', (f) => opened.push(new URL(f.url()).search));
        return adapter.importListings(ctx, { accountId: account, knownExternalIds: [], unsoldOnly: true, activeExternalIds });
      });
    const sold = (r: { listings: { externalId: string; status: string }[] }) => r.listings.filter((l) => l.status === 'sold').map((l) => l.externalId);
    // One is further down, another was deleted.
    const result = await importing([...titles(0, 30), '45', '80', '999']);
    expect(sold(result)).toEqual(['45', '80']);
    expect(result).toMatchObject({ scanned: 30, confirmed: true });
    expect(sold(await importing(titles(0, 30)))).toEqual([]);
    expect(opened.some((s) => s.includes('OUT_OF_STOCK'))).toBe(false);
  });

  it.each([0, 3])('is not misled by listings that are no longer up (%s pending)', async (pending) => {
    fb.listings = titles(0, 40).map((id) => ({ id, marketplace_listing_title: `Thing ${id}`, is_sold: false, is_pending: Number(id) <= pending, is_live: Number(id) !== 40 }));
    fb.inactive = titles(100, 130).map((id) => ({ id, marketplace_listing_title: `Old ${id}`, is_sold: true }));
    fb.saysMore = true;
    fb.active = 40;
    const result = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [], unsoldOnly: true }));
    expect(result).toMatchObject({ reachedEnd: true, confirmed: true });
    expect(result.listings.filter((l) => l.status !== 'sold')).toHaveLength(40);
  });

  it('is not stopped by a title that reads like a warning, but is by the warning', async () => {
    fb.listings = fb.listings.slice(0, 30);
    fb.listings[3]!.marketplace_listing_title = 'Poster "Suspicious  Activity" movie';
    expect(await importing({})).toMatchObject({ scanned: 30 });
    fb.listings[4]!.marketplace_listing_title = 'We noticed suspicious activity';
    expect(await importing({})).toMatchObject({ scanned: 30 });
  });

  it("doesn't take an empty or short list for a sales check", async () => {
    const check = () => run((ctx) => adapter.checkSales(ctx, { accountId: account, since: '2026-01-01T00:00:00Z', activeExternalIds: titles(0, 100) }));
    fb.listings = [];
    await expect(check()).rejects.toMatchObject({ code: 'transient' });
    fb.listings = titles(0, 16).map((id) => ({ id, marketplace_listing_title: `Thing ${id}`, is_sold: false, is_live: true }));
    await expect(check()).rejects.toMatchObject({ code: 'transient' });
    fb.listings[3]!.is_sold = true;
    fb.listings[4]!.is_pending = true;
    fb.listings[5]!.is_pending = false;
    fb.filters = false;
    expect(await check()).toEqual({ statusUpdates: [{ externalId: '4', status: 'sold' }], pending: { 5: true, 6: false }, checkedUntil: '2026-01-01T00:00:00Z' });
  });

  describe('checking for sales', () => {
    const check = (activeExternalIds: string[], maxListings: number) =>
      run((ctx) => adapter.checkSales(ctx, { accountId: account, since: '2026-01-01T00:00:00Z', activeExternalIds, maxListings }));

    it('reads what sold, however far down it is among all listings', async () => {
      fb.saysMore = true;
      const result = await check(['5', '390'], 100);
      expect(result.statusUpdates).toEqual([{ externalId: '390', status: 'sold' }]);
      expect(result.pending).toBeUndefined();
      expect(result.checkedUntil > '2026-01-01T00:00:00Z').toBe(true);
      expect(fb.asked).toEqual([]);
      expect((await check(['5'], 100)).statusUpdates).toEqual([]);
    });

    it('reads no more of what sold than it may, and says so when Facebook stops loading it', async () => {
      for (const l of fb.listings) l.is_sold = Number(l.id) > 100;
      expect((await check(['5', '390'], 60)).statusUpdates).toEqual([]);
      expect(Math.max(...fb.asked)).toBeLessThan(100);
      // It loads no more, so a sale counts, but not as a check.
      fb.saysMore = true;
      fb.onMore = () => '{}';
      expect(await check(['101', '390'], 200)).toEqual({ statusUpdates: [{ externalId: '101', status: 'sold' }], checkedUntil: '2026-01-01T00:00:00Z' });
    });

    it.each([true, false])('looks at all listings when the end of what sold is not certain (says there are more: %s)', async (saysMore) => {
      fb.saysMore = saysMore;
      fb.stuck = saysMore ? 'OUT_OF_STOCK' : null;
      expect((await check(['5', '7', '300'], 60)).pending).toBeDefined();
    });

    it('scrolls through nothing when nothing is up', async () => {
      expect(await check([], 100)).toMatchObject({ statusUpdates: [] });
      expect(fb.asked).toEqual([]);
    });

    it.each(['ignored', 'broken'])('reads all listings when the filter is %s', async (how) => {
      if (how === 'ignored') fb.filters = false;
      else for (const l of fb.listings) l.is_sold = false;
      fb.listings[4]!.is_sold = how === 'ignored';
      const { statusUpdates, pending } = await check(['5', '7', '300'], 60);
      expect(statusUpdates).toEqual(how === 'ignored' ? [{ externalId: '5', status: 'sold' }] : []);
      expect(pending).toBeDefined();
      expect(Math.max(...fb.asked)).toBeLessThan(100);
    });
  });

  it.each([
    ['a refusal', 429],
    ['an error in the data', JSON.stringify({ errors: [{ message: 'Rate limit exceeded', code: 1675004 }] })],
  ])('stops for good at %s, keeping what it has', async (_, answer) => {
    fb.onMore = (from) => (from >= 200 ? answer : undefined);
    const saved = new Set<string>();
    const report: PageContext['report'] = async (part) => {
      for (const l of part) saved.add(l.externalId);
      return true;
    };
    await expect(importing({ report })).rejects.toMatchObject({ code: 'checkpoint' });
    expect(saved.size).toBeGreaterThanOrEqual(100);
    // It doesn't ask again.
    expect(fb.asked.filter((from) => from >= 200).length).toBeLessThanOrEqual(2);
  });

  describe('taking a listing down', () => {
    const delist = (externalId: string, extra: Partial<PageContext> = {}, maxListings = 250) =>
      run((ctx) => adapter.delist({ ...ctx, ...extra }, { accountId: account, listingId: randomUUID(), externalId, reason: 'sold_elsewhere', maxListings }));

    it('marks that one sold, says it sold elsewhere, and checks', async () => {
      let acted = 0;
      expect(await delist('57', { acting: () => void acted++ })).toMatchObject({ outcome: 'ended' });
      expect(fb.clicked).toEqual(['57']);
      expect(fb.answers).toEqual(['elsewhere']);
      expect(acted).toBe(1);
      expect(fb.listings.filter((l) => l.is_sold).map((l) => l.id)).toEqual(['57', '390']);
    });

    describe("from the listing's own page", () => {
      const own = (id: string, o: Record<string, unknown> = {}) =>
        (fb.details[id] = { redacted_description: { text: 'Works' }, listing_photos: [{ image: { uri: 'https://photos.example/1.jpg' } }], ...o });

      it('finds it however far down it is, and whatever else has its title', async () => {
        own('300');
        fb.listings[7]!.marketplace_listing_title = 'Thing 300';
        let acted = 0;
        expect(await delist('300', { acting: () => void acted++ }, 100)).toMatchObject({ outcome: 'ended' });
        expect([fb.clicked, fb.answers, acted]).toEqual([['300'], ['elsewhere'], 1]);
        expect(fb.opened).toEqual(['300', '300']);
        expect(fb.asked).toEqual([]);
      });

      it('leaves one that sold already alone', async () => {
        own('390');
        expect(await delist('390')).toMatchObject({ outcome: 'sold' });
        expect(fb.clicked).toEqual([]);
      });

      it("goes to the list when the page has no button, or isn't that listing's", async () => {
        own('5');
        fb.itemButton = false;
        expect(await delist('5')).toMatchObject({ outcome: 'ended' });
        fb.itemButton = true;
        own('8');
        fb.details['9'] = '/marketplace/item/8/';
        expect(await delist('9')).toMatchObject({ outcome: 'ended' });
        expect(fb.clicked).toEqual(['5', '9']);
      });

      it('waits for a button that comes late', async () => {
        own('300');
        fb.buttonAfterMs = 350;
        expect(await delist('300', {}, 100)).toMatchObject({ outcome: 'ended' });
        expect(fb.clicked).toEqual(['300']);
        expect(fb.asked).toEqual([]);
      });

      it('is done when Facebook says the listing is gone, twice', async () => {
        expect(await delist('9001', {}, 100)).toMatchObject({ outcome: 'already_ended' });
        expect(fb.opened).toEqual(['9001', '9001']);
        fb.details['9002'] = '/marketplace/?unavailable_product=1';
        expect(await delist('9002', {}, 100)).toMatchObject({ outcome: 'already_ended' });
        // Anything else proves nothing.
        fb.details['9003'] = '/marketplace/';
        await expect(delist('9003', {}, 100)).rejects.toMatchObject({ code: 'not_found' });
        expect(fb.clicked).toEqual([]);
      });

      it("doesn't take the click for proof, and looks at the list when the page won't say", async () => {
        own('5');
        fb.onSold = () => {};
        await expect(delist('5')).rejects.toMatchObject({ code: 'transient' });
        fb.onSold = (id) => {
          fb.listings.find((l) => l.id === id)!.is_sold = true;
          fb.itemButton = false;
        };
        expect(await delist('5')).toMatchObject({ outcome: 'ended' });
        expect(fb.clicked).toEqual(['5', '5']);
      });
    });

    it('leaves one that sold already alone', async () => {
      fb.listings[4]!.is_sold = true;
      expect(await delist('5')).toMatchObject({ outcome: 'sold' });
      expect(fb.clicked).toEqual([]);
    });

    it("clicks nothing when it can't be sure which one, or can't find it", async () => {
      fb.listings[7]!.marketplace_listing_title = 'Thing  5';
      await expect(delist('5')).rejects.toMatchObject({ code: 'error', message: expect.stringContaining('more than one') });
      await expect(delist('300', {}, 100)).rejects.toMatchObject({ code: 'not_found' });
      expect(Math.max(...fb.asked)).toBeLessThan(140);
      expect(fb.clicked).toEqual([]);
    });

    it("doesn't take the click for proof", async () => {
      fb.onSold = () => {};
      await expect(delist('5')).rejects.toMatchObject({ code: 'transient' });
      expect(fb.clicked).toEqual(['5']);
    });

    it('stops at a warning after the click', async () => {
      fb.onSold = () => void (fb.sellingPage = '/checkpoint/1/');
      await expect(delist('5')).rejects.toMatchObject({ code: 'checkpoint' });
    });

    it('clicks nothing once called off', async () => {
      const stop = new AbortController();
      const acting = () => {
        stop.abort(new Error('called off'));
        stop.signal.throwIfAborted();
      };
      await expect(delist('5', { acting })).rejects.toThrow('called off');
      expect(fb.clicked).toEqual([]);
    });
  });

  describe('renewing', () => {
    const renew = async (o: { wanted?: string[]; others?: string[]; max?: number }, extra: Partial<PageContext> = {}) =>
      run((ctx) => adapter.renewListings({ ...ctx, ...extra }, { accountId: account, wanted: [], others: [], max: 10, ...o }));
    /** Makes the first `n` old enough. */
    const old = (n: number) => {
      for (const l of fb.listings.slice(0, n)) l.marketplace_bump_info = renewal(0);
    };
    const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));

    it('renews what was asked for first, then others Facebook offers, and nothing else', async () => {
      old(6);
      fb.listings[1]!.marketplace_bump_info = renewal(0, 5);
      const result = await renew({ wanted: ['5'], others: ['1', '2', '4', '300'], max: 10 });
      expect(fb.renewed).toEqual(['5', '1', '4']);
      expect(result.renewed).toEqual(['5', '1', '4'].map((externalId) => ({ externalId, renewal: { inDays: 7, left: 4 } })));
      // It showed all it has, so the rest can't be renewed.
      expect(result).toMatchObject({ refused: [], more: false });
      // Too often already: Facebook would delete it and post it again.
      expect(fb.relisted).toEqual([]);
    });

    it('goes on with the next 20, up to the limit, and saves one by one', async () => {
      old(60);
      const saved: string[] = [];
      const result = await renew({ others: numbers(1, 60), max: 25 }, {
        reportRenewed: async (renewed, refused) => {
          expect(refused).toEqual([]);
          saved.push(...renewed.map((r) => r.externalId));
          return true;
        },
      });
      expect(fb.renewed).toEqual(numbers(1, 25));
      expect(saved).toEqual(fb.renewed);
      expect(result.renewed).toEqual([]);
      expect(result.more).not.toBe(false);
    });

    it('leaves alone what the window does not offer', async () => {
      old(60);
      const result = await renew({ wanted: ['3', '45', '21'] });
      // The 21st moved up once the 3rd was renewed.
      expect(fb.renewed).toEqual(['3', '21']);
      expect(result).toMatchObject({ renewed: [{ externalId: '3' }, { externalId: '21' }], refused: ['45'] });
      expect(result.more).not.toBe(false);
      expect(fb.opened).toEqual([]);
    });

    it('takes only what is up for renewal, and says when there is nothing', async () => {
      expect(await renew({ others: ['1'] })).toMatchObject({ renewed: [], more: false });
      expect(fb.renewed).toEqual([]);
    });

    it("doesn't take the click for proof, and gives up when it goes wrong twice", async () => {
      old(8);
      const refused: string[] = [];
      const reportRenewed = async (_: unknown, ids: string[]) => !!refused.push(...ids);
      fb.onRenew = (id) => id !== '2';
      expect(await renew({ others: numbers(1, 3) }, { reportRenewed })).toMatchObject({ more: false });
      expect(refused).toEqual(['2']);
      expect(fb.renewed).toEqual(['1', '2', '3']);
      fb.onRenew = () => false;
      await expect(renew({ others: numbers(4, 8) })).rejects.toMatchObject({ code: 'error' });
      expect(fb.renewed).toEqual(['1', '2', '3', '4', '5']);
    });

    it('stops when called off', async () => {
      old(5);
      const stop = new AbortController();
      const reportRenewed = async () => {
        stop.abort(new Error('called off'));
        return true;
      };
      await expect(renew({ others: numbers(1, 5) }, { reportRenewed, signal: stop.signal })).rejects.toThrow('called off');
      expect(fb.renewed).toEqual(['1']);
    });

    it('saves what it did when it is called off during a click, or saving failed before', async () => {
      old(5);
      const stop = new AbortController();
      const saved: string[][] = [];
      const reportRenewed = async (renewed: { externalId: string }[]) => saved.push(renewed.map((r) => r.externalId)) > 1;
      fb.onRenew = (id) => {
        if (id === '2') stop.abort(new Error('called off'));
        return true;
      };
      await expect(renew({ others: numbers(1, 5) }, { reportRenewed, signal: stop.signal })).rejects.toThrow('called off');
      expect(saved).toEqual([['1'], ['1', '2']]);
    });

    it('is not put off by one the window leaves out, or by a title that reads like a warning', async () => {
      old(30);
      delete fb.listings[4]!.primary_listing_photo;
      fb.listings[4]!.listing_price = { formatted_amount: null };
      fb.listings[7]!.marketplace_listing_title = 'Unusual Activity, a novel';
      const result = await renew({ others: numbers(1, 30), max: 28 });
      expect(fb.renewed).not.toContain('5');
      expect(fb.renewed).toHaveLength(28);
      expect(result.more).not.toBe(false);
    });
  });

  describe('listing an item', () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(2000)]);
    const coat = {
      title: "Wool coat, women's M",
      description: 'Warm.\n\nNot subject to unusual activity.',
      price: { amountCents: 125_000, currency: 'USD' },
      details: { categoryId: "Women's clothing & shoes", conditionId: 'Used - Good' },
    };
    const posting = async (o: object = {}, extra: Partial<PageContext> = {}) => {
      const post = { accountId: account, itemId: randomUUID(), quantity: 1, photoIds: Array.from({ length: 12 }, () => randomUUID()), ...coat, ...o };
      let asked = 0;
      const publishing = async () => void asked++;
      const done = run((ctx) => adapter.postListing({ ...ctx, photo: async () => jpeg, publishing, ...extra }, post));
      return { result: await done.catch((err: unknown) => err), asked: () => asked };
    };

    it('fills in the form, asks before it publishes, and finds the listing', async () => {
      const { result, asked } = await posting();
      expect(result).toEqual({ externalId: '7001', url: 'https://www.facebook.com/marketplace/item/7001/' });
      expect(asked()).toBe(1);
      expect(fb.published).toHaveLength(1);
      const sent = fb.published[0]!;
      expect(sent).toMatchObject({ title: coat.title, description: coat.description, price: '$1,250', category: coat.details.categoryId, condition: 'Used - Good' });
      expect(sent.photos).toHaveLength(10);
      expect(sent.photos).toContainEqual({ name: 'photo-1.jpg', size: 2002, head: [0xff, 0xd8] });
    });

    it('lists the first one of an account, on a form without further pages', async () => {
      fb.listings = [];
      fb.form.pages = 1;
      expect((await posting({ description: '' })).result).toMatchObject({ externalId: '7001' });
    });

    it('leaves it alone when a listing with that title is there', async () => {
      fb.listings[3]!.marketplace_listing_title = coat.title.toUpperCase();
      const { result, asked } = await posting();
      expect(result).toMatchObject({ code: 'unsupported', message: expect.stringContaining('already have') });
      expect(asked()).toBe(0);
      // A sold one is history.
      fb.listings[3]!.is_sold = true;
      expect((await posting()).result).toMatchObject({ externalId: '7001' });
    });

    it.each([
      ['a category that is gone', { categories: ['Furniture'] }, 'error', 'the category "Women'],
      ['no way to publish', { pages: 9 }, 'error', '"Publish" wasn\'t there'],
      ['another page', { goTo: '/marketplace/' }, 'error', 'different page'],
      ['a security check', { goTo: '/checkpoint/1/' }, 'checkpoint', 'security check'],
    ])('publishes nothing at %s', async (_, form, code, message) => {
      Object.assign(fb.form, form);
      const { result, asked } = await posting();
      expect(result).toMatchObject({ code, message: expect.stringContaining(message) });
      expect(asked()).toBe(0);
      expect(fb.published).toEqual([]);
    });

    it('publishes nothing at a price Facebook reads differently', async () => {
      const { result } = await posting({ price: { amountCents: 1250, currency: 'USD' } });
      expect(result).toMatchObject({ code: 'unsupported', message: expect.stringContaining('It made "$1,250" of it') });
      expect(fb.published).toEqual([]);
    });

    it('publishes nothing without a yes', async () => {
      const publishing = async () => {
        throw new Error('called off');
      };
      expect((await posting({}, { publishing })).result).toMatchObject({ message: 'called off' });
      expect(fb.published).toEqual([]);
    });

    it("doesn't take the click for proof, nor another listing for the new one", async () => {
      fb.form.onPublish = () => {};
      expect((await posting()).result).toMatchObject({ code: 'error', message: expect.stringContaining("doesn't show up") });
      // One further down that OpenVend knows about, and that only shows now.
      fb.form.onPublish = (sent) => fb.listings.unshift({ id: '55', marketplace_listing_title: sent.title, is_sold: false, is_live: true });
      expect((await posting({ knownExternalIds: ['55'] })).result).toMatchObject({ code: 'error' });
      expect(fb.published).toHaveLength(2);
    });

    it('stops at a warning after publishing', async () => {
      fb.form.onPublish = () => void (fb.sellingPage = '/checkpoint/1/');
      expect((await posting()).result).toMatchObject({ code: 'checkpoint' });
      expect(fb.published).toHaveLength(1);
    });
  });

  describe('reading details', () => {
    const photo = (name: string) => ({ image: { uri: `https://photos.example/${name}.jpg` } });
    const coat = {
      redacted_description: { text: 'Warm. Not subject to unusual activity.' },
      attribute_data: [
        { attribute_name: 'Condition', value: 'used_good', label: 'Used - Good' },
        { attribute_name: 'Brand', value: 'Pendleton' },
        { attribute_name: 'Clothing size', value: '', label: 'L' },
        { attribute_name: 'Color', label: null },
      ],
      marketplace_listing_category_id: '1266429133383966',
      marketplace_listing_category_name: 'Coats',
      creation_time: 1_790_000_000,
      listing_photos: [photo('a'), photo('b'), photo('a')],
    };
    const strange = { something: 'else' };
    const reading = async (externalIds: string[], extra: Partial<PageContext> = {}) => {
      const saved = { details: [] as string[], unread: [] as string[] };
      const reportDetails: PageContext['reportDetails'] = async (details, unread) => {
        saved.details.push(...details.map((d) => d.externalId));
        saved.unread.push(...unread);
        return true;
      };
      const done = run((ctx) => adapter.readDetails({ ...ctx, reportDetails, ...extra }, { accountId: account, externalIds }));
      return { saved, result: await done.catch((err: unknown) => err) };
    };

    it('opens each once, and keeps what is its own', async () => {
      // A title like that is no warning.
      fb.details = { 1: { ...coat, marketplace_listing_title: 'Poster: Suspicious Activity' } };
      const { result } = await reading(['1'], { reportDetails: async () => false });
      expect(result).toEqual({
        details: [
          {
            externalId: '1',
            description: 'Warm. Not subject to unusual activity.',
            condition: 'Used - Good',
            brand: 'Pendleton',
            category: 'Coats',
            photoUrls: ['https://photos.example/a.jpg', 'https://photos.example/b.jpg'],
            listedAt: new Date(1_790_000_000_000).toISOString(),
            canMarkSold: true,
            categoryId: '1266429133383966',
            attributes: { Condition: 'Used - Good', Brand: 'Pendleton', 'Clothing size': 'L' },
          },
        ],
        unread: [],
      });
      expect(fb.clicked).toEqual([]);
    });

    it('saves as it goes, and passes over what is gone or odd', async () => {
      fb.details = { 1: strange, 2: coat, 4: '/marketplace/', 5: coat };
      const { result, saved } = await reading(['1', '2', '3', '4', '5']);
      expect(fb.opened).toEqual(['1', '2', '3', '4', '5']);
      expect(saved).toEqual({ details: ['2', '5'], unread: ['1', '3', '4'] });
      expect(result).toEqual({ details: [], unread: [] });
    });

    it("gives up soon when it can't read any", async () => {
      fb.details = Object.fromEntries(titles(0, 9).map((id) => [id, strange]));
      const { result, saved } = await reading(titles(0, 9));
      expect(result).toMatchObject({ code: 'error', message: expect.stringContaining('looks different') });
      expect(fb.opened).toEqual(['1', '2', '3']);
      expect(saved.unread).toEqual([]);
      // Deleted ones aren't the page's fault.
      fb.details = {};
      fb.listings = [];
      expect((await reading(['7', '8', '9', '10'])).result).toEqual({ details: [], unread: ['7', '8', '9', '10'] });
    });

    it('stops at a security check', async () => {
      fb.details = { 1: coat, 2: '/checkpoint/1/', 3: coat };
      const { result, saved } = await reading(['1', '2', '3']);
      expect(result).toMatchObject({ code: 'checkpoint' });
      expect(saved.details).toEqual(['1']);
      expect(fb.opened).toEqual(['1', '2']);
    });
  });

  it("doesn't take another page for the list", async () => {
    fb.sellingPage = '/marketplace/seller';
    await expect(importing({})).rejects.toMatchObject({ code: 'error', message: expect.stringContaining('a different page') });
  });

  it('makes way when told to', async () => {
    const stop = new AbortController();
    fb.onMore = (from) => {
      if (from === 100) stop.abort(new Error('sign-in'));
      return undefined;
    };
    await expect(importing({ signal: stop.signal })).rejects.toThrow('sign-in');
    expect(Math.max(...fb.asked)).toBeLessThanOrEqual(140);
  });
});

it('turns away a different user and lets the person try again', async () => {
  const p = person('42');
  const done = browsers.use(randomUUID(), (c) => p.signIn.run(c));
  await p.logIn();
  await until(() => p.seen.notice !== null);
  await new Promise((r) => setTimeout(r, 1000));
  fb.user = '42';
  await p.logIn();
  expect(await done).toBe('42');
});

it('tells which kind of field was clicked, also inside frames, and when it is none', async () => {
  const inner = '<body style="margin:0"><input inputmode="numeric" style="width:300px;height:40px">';
  const server = createServer((req, res) => {
    const { port } = server.address() as AddressInfo;
    res.setHeader('content-type', 'text/html');
    if (req.url === '/inner') return res.end(inner);
    // Another site in the frame, as with security checks.
    res.end(`<body style="margin:0"><style>input,iframe,div{display:block;border:0;padding:0;margin:0;width:300px;height:50px}</style>
      <input type="email"><input type="password"><iframe src="http://localhost:${port}/inner"></iframe><input type="checkbox">
      <input readonly><div id="s"></div><script>s.attachShadow({mode:'open'}).innerHTML='<input style="width:300px;height:40px">'</script>`);
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  const stub: BrowserAdapter = { id: 'stub', jobTypes: [], signInUrl: `http://127.0.0.1:${port}/`, signedInUser: async () => null };
  const told: string[] = [];
  let live = false;
  const signIn: LiveSignIn = new LiveSignIn(
    stub,
    { live: () => (live = true), notice() {}, picture: () => signIn.ack(), field: (f, clicked) => told.push(`${f} ${clicked}`) },
    null,
    { width: 900, height: 640 },
  );
  const done = browsers.use(randomUUID(), (c) => signIn.run(c));
  await until(() => live);
  const click = async (y: number) => {
    told.length = 0;
    for (const action of ['down', 'up'] as const) signIn.input({ type: 'mouse', action, x: 20, y, clickCount: 1 });
    await until(() => told.length > 0);
    return told[0];
  };
  const kinds = [];
  // The same field twice: its keyboard may have been put away in between.
  for (const y of [25, 25, 75, 120, 175, 225, 270, 500]) kinds.push(await click(y));
  signIn.abort();
  await done;
  server.closeAllConnections();
  server.close();
  expect(kinds).toEqual(['username true', 'username true', 'password true', 'number true', 'null true', 'null true', 'text true', 'null true']);
});

it('stops when aborted', async () => {
  const p = person();
  const done = browsers.use(randomUUID(), (c) => p.signIn.run(c));
  await until(() => p.seen.live);
  p.signIn.abort();
  expect(await done).toBeNull();
});

it('turns passkeys down at once, so the page can offer something else', async () => {
  // Signing in starts on one site and asks for the passkey on another, and then in a new window.
  const server = createServer((req, res) => {
    const { port } = server.address() as AddressInfo;
    res.setHeader('content-type', 'text/html');
    if (req.url === '/') return res.end(`<script>location = 'http://localhost:${port}/ask'</script>`);
    res.end(`<title>asking</title><h1>Use your passkey</h1><script>
      const challenge = new Uint8Array(32);
      const outcome = (p) => p.then(() => 'worked', (e) => e.name);
      (async () => {
        const saved = { type: 'public-key', id: new Uint8Array(32), transports: ['hybrid', 'internal'] };
        const used = await outcome(navigator.credentials.get({ publicKey: { challenge, rpId: 'localhost', allowCredentials: [saved] } }));
        const added = await outcome(navigator.credentials.create({ publicKey: { challenge, rp: { name: 'x' },
          user: { id: challenge, name: 'x', displayName: 'x' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } }));
        document.title = used + ' ' + added;
      })();
    </script>`);
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  const titles: string[] = [];
  const stub: BrowserAdapter = {
    id: 'stub',
    jobTypes: [],
    signInUrl: `http://127.0.0.1:${port}/`,
    async signedInUser({ page }) {
      titles.push(await page.title());
      if (titles.at(-1) !== 'NotAllowedError NotAllowedError') return null;
      if (page.context().pages().length > 1) return '1';
      await page.context().newPage().then((p) => p.goto(`http://localhost:${port}/ask`));
      return null;
    },
  };
  const notices: (string | null)[] = [];
  const signIn: LiveSignIn = new LiveSignIn(stub, { live() {}, notice: (m) => notices.push(m), field() {}, picture: () => signIn.ack() }, null, { width: 900, height: 640 });
  const giveUp = setTimeout(() => signIn.abort(), 45_000);
  const user = await browsers.use(randomUUID(), (c) => signIn.run(c));
  clearTimeout(giveUp);
  server.closeAllConnections();
  server.close();
  expect(notices).toEqual([expect.stringContaining('Try another way')]);
  expect({ user, last: titles.at(-1) }).toEqual({ user: '1', last: 'NotAllowedError NotAllowedError' });
});

it('signs out of the site someone signed in with, once the marketplace has them', async () => {
  // The marketplace is at 127.0.0.1 and sends people to "localhost" to sign in, which sends them back.
  const server = createServer((req, res) => {
    const { port } = server.address() as AddressInfo;
    const go = (to: string, cookie: string) => res.writeHead(302, { location: to, 'set-cookie': `${cookie}; Path=/` }).end();
    if (req.url === '/') return go(`http://localhost:${port}/account`, 'visitor=1');
    if (req.url === '/account') return go(`http://127.0.0.1:${port}/in`, 'other_account=1');
    res.setHeader('set-cookie', 'session=42; Path=/').end('in');
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  const stub: BrowserAdapter = {
    id: 'stub',
    jobTypes: [],
    signInUrl: `http://127.0.0.1:${port}/`,
    signedInUser: async ({ context }) => (await context.cookies(`http://127.0.0.1:${port}/`)).find((c) => c.name === 'session')?.value ?? null,
    keepsCookie: (domain) => domain === '127.0.0.1',
  };
  const signIn: LiveSignIn = new LiveSignIn(stub, { live() {}, notice() {}, field() {}, picture: () => signIn.ack() }, null, { width: 900, height: 640 });
  const giveUp = setTimeout(() => signIn.abort(), 45_000);
  const left = await browsers.use(randomUUID(), async (c) => ({ user: await signIn.run(c), cookies: (await c.cookies()).map((k) => `${k.domain} ${k.name}`).sort() }));
  clearTimeout(giveUp);
  server.closeAllConnections();
  server.close();
  expect(left).toEqual({ user: '42', cookies: ['127.0.0.1 session', '127.0.0.1 visitor'] });
});

it.each([
  ['freezes', 'The marketplace page stopped responding.', 1, true],
  ['crashes', 'The marketplace page crashed.', 3, false],
])('gives up on a page that %s, and has a browser for the next visit', async (what, message, attempt, retryable) => {
  const account = randomUUID();
  let claimed = false;
  const failed: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url!.endsWith('/claim')) {
      if (claimed) return res.writeHead(204).end();
      claimed = true;
      return res.end(JSON.stringify({ id: randomUUID(), type: 'import_listings', marketplace: 'facebook', accountId: account, payload: { accountId: account }, attempt, leaseExpiresAt: new Date().toISOString() }));
    }
    if (req.url!.endsWith('/fail')) failed.push(JSON.parse(body));
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const config = { serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: async () => 'ovw_test' } as unknown as Config;
  const stuck = {
    ...{ id: 'facebook', jobTypes: ['import_listings'], signInUrl: '', signedInUser: async () => null },
    async importListings({ page }: PageContext) {
      await page.goto(fb.origin);
      if (what === 'crashes') await page.goto('chrome://crash').catch(() => {});
      else await page.evaluate(() => void setTimeout(() => { for (;;); }, 50));
      // As the scrolling does: no time limit.
      for (;;) await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
    },
  } as unknown as BrowserAdapter;
  const loop = new JobLoop(config, browsers, new Map([['facebook', stuck]]), () => false, { everyMs: 200, givesUpMs: 1500 });
  const running = loop.start();
  await until(() => failed.length > 0);
  loop.stop();
  await running;
  server.closeAllConnections();
  server.close();
  expect(failed).toEqual([{ error: { code: 'transient', message, retryable, retryAfterSeconds: 300 } }]);
  expect(await browsers.use(account, async (c) => (await c.pages()[0]!.goto(fb.origin))!.status())).toBe(200);
}, 60_000);
