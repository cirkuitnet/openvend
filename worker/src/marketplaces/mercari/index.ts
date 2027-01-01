import { setTimeout as sleep } from 'node:timers/promises';
import {
  AdapterError,
  type CheckSalesPayload,
  type CheckSalesResultInput,
  type DelistPayload,
  type DelistResult,
  type ListingDetailsInput,
  type PostListingPayload,
  type PostListingResult,
  type ReadDetailsPayload,
  type ReadDetailsResultInput,
  type ExternalSaleInput,
  type ImportListingsPayload,
  type ImportListingsResultInput,
} from '@openvend/contract';
import type { Page } from 'playwright';
import { MAX_CENTS, MAX_PHOTOS, MIN_CENTS, SELL, SellForm, shippingFrom } from './create.js';
import { log } from '../../log.js';
import type { BrowserAdapter, PageContext } from '../adapter.js';
import { type ListPage, ListReader, type MercariItem, type Tab, isSale, toListing, toSale } from './listings.js';
import { MY_LISTINGS, assertUsable, isSignInPage, looksSignedIn, sellerOn, showsCheck } from './session.js';

/** A list has this many pages at most: 20 listings each. */
const MAX_PAGES = 500;
/** How long a page of the list may take to show its listings. */
const PAGE_MS = 30_000;
/** Listings per save, as many as the server takes at once. */
const MAX_PART = 500;
/** While someone signs in: how long to leave them alone before opening their listings again. */
const LOOK_AGAIN_MS = 20_000;

/** The one button on a listing's edit page that says "Deactivate" while it is for sale, and "Activate" once it isn't. */
const TOGGLE = '[data-testid="ActivateDeactivateButton"]';
/** Mercari's words for a listing that is for sale, one the seller took down, and one that has a buyer. */
const FOR_SALE = 'on_sale';
const TAKEN_DOWN = 'stop';
const BOUGHT = ['sold_out', 'trading'];

const DEACTIVATED: DelistResult = { outcome: 'ended', message: 'Deactivated' };
const ALREADY_DOWN: DelistResult = { outcome: 'already_ended', message: 'It was already inactive on Mercari' };
const ALREADY_SOLD: DelistResult = { outcome: 'sold', message: 'It has a buyer on Mercari' };

/** How many of the newest listings to look through for one that was just put up. */
const RECENT = 40;
/** How often to look for it. */
const LOOKS = 3;

/** One of the seller's lists, read to its end or as far as was asked. */
interface ListRead {
  items: MercariItem[];
  /** Mercari's own count agrees with what was read, and it said that no page follows. */
  proven: boolean;
  /** Stopped before the end, because that was enough. */
  stopped: boolean;
  total: number | null;
  sortBy: string | null;
}

/**
 * Mercari. It opens the seller's own lists page by page and reads what Mercari's page loads for them. The
 * one thing it changes there is to click "Deactivate" on a listing that has to come down, which the seller
 * can undo with "Activate", and to fill in and send the form for a new listing. It never deletes, and it
 * never signs in (a person does, see sign-in.ts).
 */
export class MercariAdapter implements BrowserAdapter {
  readonly id = 'mercari';
  readonly jobTypes = ['import_listings', 'check_sales', 'delist', 'read_details', 'post_listing'] as const;
  /** When each page that someone is signing in on was last sent to their listings. */
  private readonly sent = new WeakMap<Page, number>();

  constructor(
    private readonly origin = 'https://www.mercari.com',
    /** Pauses between steps, shortened in tests. */
    private readonly pace = 1,
    /** Where people open their listings. */
    private readonly linkOrigin = origin,
  ) {}

  /** Their own listings: Mercari asks whoever isn't signed in to do that first. */
  get signInUrl(): string {
    return `${this.origin}${MY_LISTINGS}/active/`;
  }

  /** Mercari's own cookies, and not those of Google, Apple or Facebook, where someone signed in with one of them. */
  keepsCookie(domain: string): boolean {
    const site = new URL(this.origin).hostname.replace(/^www\./, '');
    const host = domain.replace(/^\./, '');
    return host === site || host.endsWith(`.${site}`);
  }

  /**
   * Mercari's number for the seller shows only with their own listings. Whoever signed in from another
   * page is taken there once it looks like they are in.
   */
  async signedInUser({ page }: PageContext): Promise<string | null> {
    if (isSignInPage(page.url()) || new URL(page.url()).origin !== this.origin || (await showsCheck(page))) return null;
    const seller = await sellerOn(page);
    // Their own listings only show to them.
    if (seller) return new URL(page.url()).pathname.startsWith(`${MY_LISTINGS}/`) || (await looksSignedIn(page)) ? seller : null;
    if (!(await looksSignedIn(page))) return null;
    // Already there: give the page time to load them.
    const last = this.sent.get(page) ?? (page.url().startsWith(this.signInUrl) ? Date.now() : 0);
    this.sent.set(page, last);
    if (Date.now() - last > LOOK_AGAIN_MS * this.pace) {
      this.sent.set(page, Date.now());
      await page.goto(this.signInUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    }
    return null;
  }

  /**
   * What is for sale, and what the seller took down for now. Mercari counts its lists, so this can tell
   * that it has seen everything. What sold is left to the sales check, which knows the orders.
   */
  async importListings(ctx: PageContext, payload: ImportListingsPayload): Promise<ImportListingsResultInput> {
    const reader = new ListReader();
    const stop = reader.listen(ctx.page);
    const read: MercariItem[] = [];
    try {
      const active = await this.readList(ctx, reader, 'active', {
        enough: (n) => n >= (payload.maxListings ?? Infinity),
        each: (page) => void read.push(...page.items),
      });
      const listings = unique(active.items).map((item, i) => toListing(item, 'active', this.linkOrigin, i + 1));
      // Only where it matters: a listing OpenVend has as up, which isn't any more.
      const up = new Set(listings.map((l) => l.externalId));
      const missing = (payload.activeExternalIds ?? payload.knownExternalIds).some((id) => !up.has(id));
      if (active.proven && missing) {
        const inactive = await this.readList(ctx, reader, 'inactive', { enough: () => false }).catch((err: unknown) => {
          // What is for sale was read, which is what this visit was for.
          if (!(err instanceof AdapterError) || err.code !== 'error') throw err;
          log(`mercari inactive listings: ${err.message}`);
          return null;
        });
        for (const item of unique(inactive?.items ?? [])) {
          if (!listings.some((l) => l.externalId === item.id)) listings.push(toListing(item, 'inactive', this.linkOrigin));
        }
      }
      log(`mercari listings: ${active.items.length} for sale${active.total === null ? '' : ` of ${active.total}`}${active.proven ? ', all of them' : ''}`);
      return {
        // Never as sold from here: on Mercari a sale is an order, and the sales check reports those.
        listings: listings.filter((l) => l.status !== 'sold'),
        scanned: active.items.length,
        reachedEnd: !active.stopped,
        // That nothing is for sale takes a second look to believe: an empty answer may be a hiccup.
        confirmed: active.proven && listings.length > 0,
        complete: active.proven,
      };
    } catch (err) {
      // Keep what was read before Mercari objected or someone needed the browser.
      const part = unique(read).map((item) => toListing(item, 'active', this.linkOrigin));
      while (ctx.report && part.length) if (!(await ctx.report(part.splice(0, MAX_PART), read.length).catch(() => false))) break;
      throw err;
    } finally {
      stop();
    }
  }

  /**
   * Every sale on Mercari is an order with a number of its own, so one is counted once however often it is
   * seen. Orders that are under way come first, then the finished ones as far back as was asked.
   */
  async checkSales(ctx: PageContext, payload: CheckSalesPayload): Promise<CheckSalesResultInput> {
    const checkedUntil = new Date().toISOString();
    const since = new Date(payload.since).getTime() / 1000;
    const reader = new ListReader();
    const stop = reader.listen(ctx.page);
    try {
      const max = payload.maxListings ?? Infinity;
      const open = await this.readList(ctx, reader, 'in_progress', { enough: (n) => n >= max });
      let older = false;
      const done = await this.readList(ctx, reader, 'complete', {
        // Only a list with the latest change first can be left early.
        each: (page) => void (older ||= page.newestFirst && page.items.length > 0 && page.items.every((i) => i.updated !== null && i.updated < since)),
        enough: (n) => older || n >= max,
      });
      const sales = new Map<string, ExternalSaleInput>();
      let unnumbered = 0;
      let others = 0;
      const add = (item: MercariItem) => {
        if (!isSale(item)) return void others++;
        const sale = toSale(item, checkedUntil);
        if (!item.order) unnumbered++;
        sales.set(sale.orderId, sale);
      };
      // Every order that is under way: the server counts each once, however often it hears of it.
      open.items.forEach(add);
      // A finished one that changed since is found again, and counted once.
      done.items.filter((item) => item.updated === null || item.updated >= since).forEach(add);
      // Stopped at the limit, with more orders below that nobody has looked at.
      const cut = open.stopped || (done.stopped && !older);
      log(
        `mercari orders: ${open.items.length} under way, ${done.items.length} finished read (sorted by ${done.sortBy ?? 'what Mercari chose'}), ` +
          `${sales.size} to report${unnumbered ? `, ${unnumbered} without an order number` : ''}${others ? `, ${others} that aren't sales` : ''}${cut ? ', stopped at the limit' : ''}`,
      );
      // Then the next look starts where this one did.
      return { sales: [...sales.values()], statusUpdates: [], checkedUntil: cut ? payload.since : checkedUntil };
    } finally {
      stop();
    }
  }

  /**
   * Takes a listing down with "Deactivate" on its edit page, and looks at the listing again to see that it
   * took. One that has a buyer is left alone: that is a sale, and a person has to sort out the two.
   */
  async delist(ctx: PageContext, { externalId }: DelistPayload): Promise<DelistResult> {
    const { page, signal } = ctx;
    let status = await this.statusOf(ctx, externalId);
    if (status === null) {
      // Once could be a hiccup.
      await this.pause(10, 20, signal);
      status = await this.statusOf(ctx, externalId);
    }
    if (status === null) throw new AdapterError('transient', "Mercari didn't show this listing");
    if (BOUGHT.includes(status)) return ALREADY_SOLD;
    if (status === TAKEN_DOWN) return ALREADY_DOWN;
    if (status !== FOR_SALE) throw new AdapterError('error', `Mercari shows this listing as "${status}". Check it on Mercari.`);

    await this.pause(2, 5, signal);
    await this.open(page, `/sell/edit/${externalId}/`, signal);
    const editing = () => new URL(page.url()).pathname.replace(/\/?$/, '/') === `/sell/edit/${externalId}/`;
    const toggle = page.locator(TOGGLE);
    await toggle.first().waitFor({ timeout: Math.max(30_000 * this.pace, 2000) }).catch(() => {});
    await assertUsable(page);
    if (!editing()) throw new AdapterError('error', 'Mercari opened a different page.');
    // Only the one button, saying the one thing: "Delete" is right next to it, and the same button
    // says "Activate" on a listing that is down. The click can't land on either.
    const button = toggle.filter({ hasText: /^\s*Deactivate\s*$/ });
    if ((await toggle.count()) !== 1 || (await button.count()) !== 1) {
      throw new AdapterError('error', 'Mercari has no "Deactivate" button for this listing.');
    }
    await button.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await this.pause(1.5, 3.5, signal);
    if (!editing()) throw new AdapterError('transient', 'Mercari left the page of this listing');
    // Something lies over it: nothing was clicked.
    await button.click({ trial: true, timeout: 10_000 }).catch((cause: unknown) => {
      throw new AdapterError('transient', `Couldn't reach "Deactivate" on Mercari's page`, { cause });
    });
    ctx.acting?.();
    await button.click({ timeout: 10_000 });
    await this.pause(2, 4);
    if (editing()) await this.confirm(page);
    await this.pause(2, 4);

    const now = await this.statusOf(ctx, externalId);
    if (now === TAKEN_DOWN) return DEACTIVATED;
    // Bought in the very moment: the click then did nothing.
    if (now !== null && BOUGHT.includes(now)) return ALREADY_SOLD;
    throw new AdapterError('transient', 'Clicked "Deactivate", but Mercari still shows it as active');
  }

  /**
   * Puts an item up with Mercari's own form for a new listing, and finds it among the seller's listings
   * afterwards. Anything unexpected ends the visit before the form is sent.
   */
  async postListing(ctx: PageContext, post: PostListingPayload): Promise<PostListingResult> {
    const { page, signal } = ctx;
    if (!ctx.publishing || !ctx.photo) throw new Error('post_listing needs a server');
    const cents = post.price.amountCents;
    if (cents < MIN_CENTS || cents > MAX_CENTS) throw new AdapterError('unsupported', 'Mercari takes prices from $1 to $2,000');
    if (post.description.trim().split(/\s+/).filter(Boolean).length < 5) {
      throw new AdapterError('unsupported', 'Mercari wants a description of at least five words');
    }
    const photos: Buffer[] = [];
    for (const id of post.photoIds.slice(0, MAX_PHOTOS)) photos.push(await ctx.photo(id));

    const title = squash(post.title);
    const forSale = async () => {
      const reader = new ListReader();
      const stop = reader.listen(page);
      try {
        return unique((await this.readList(ctx, reader, 'active', { enough: (n) => n >= RECENT })).items);
      } finally {
        stop();
      }
    };
    const before = await forSale();
    if (before.some((l) => squash(l.name) === title)) throw new AdapterError('unsupported', 'You already have a Mercari listing with this title. Change the title or take that one down');
    const known = new Set([...before.map((l) => l.id), ...(post.knownExternalIds ?? [])]);

    const check = () => assertUsable(page, [post.title, post.description]);
    const pause = (min: number, max: number) => this.pause(min, max, signal);
    await this.pause(2, 5, signal);
    await this.open(page, SELL, signal);
    await this.pause(3, 6, signal);
    await check();
    if (new URL(page.url()).pathname.replace(/\/?$/, '/') !== SELL) throw new AdapterError('error', "Couldn't start a new listing: Mercari opened a different page.");
    const form = new SellForm(page, pause, check, Math.max(20_000 * this.pace, 1500));
    await form.fillIn(post, photos, shippingFrom(post.settings));
    const list = await form.toList();
    await this.pause(2, 5, signal);
    await check();
    await form.verify();
    await ctx.publishing();
    // From here on it may be up, whatever goes wrong.
    await list.click({ timeout: 10_000 });
    await sleep(Math.max(4000 * this.pace, 300));
    log(`mercari new listing, after the click: ${await form.shows()}`);
    if (await form.asksForCard()) {
      throw new AdapterError('error', 'Mercari asks for a card or Instant Pay on your account before it lists. Start a listing on Mercari to add one, then try again', {
        accountUrl: `${this.linkOrigin}/sell/`,
        notUp: true,
      });
    }
    // Leaving early could cut it off. Mercari moves on by itself when it's done.
    await page.waitForURL((url) => !onForm(url), { timeout: Math.max(60_000 * this.pace, 3000) }).catch(() => {});
    await this.pause(3, 6);
    // Still on the form: what it says is why.
    const stayed = onForm(new URL(page.url()));
    const refused = stayed ? [await form.complaints(), await form.windowSays()].filter(Boolean).join(' ') : '';
    log(`mercari new listing, a while after: ${await form.shows()}`);
    await assertUsable(page, [post.title, post.description]);

    // Mercari goes on to "/sell/confirmation/<id>/", which names the new listing: one that wasn't there before.
    const path = new URL(page.url()).pathname;
    const said = CONFIRMED.exec(path)?.[1];
    if (said && !known.has(said)) return { externalId: said, url: `${this.linkOrigin}/us/item/${said}/`, ...form.offers };
    // Or it is on a listing's own page, with this title.
    const there = /\/item\/(m\d+)/.exec(path)?.[1];
    if (there && !known.has(there) && squash(await page.title()).includes(title)) return { externalId: there, url: `${this.linkOrigin}/us/item/${there}/`, ...form.offers };
    for (let look = 1; look <= LOOKS; look++) {
      const fresh = (await forSale()).filter((l) => squash(l.name) === title && !known.has(l.id));
      if (fresh.length > 1) throw new AdapterError('error', 'Mercari shows two new listings with this title. Remove the duplicate on Mercari');
      if (fresh[0]) return { externalId: fresh[0].id, url: `${this.linkOrigin}/us/item/${fresh[0].id}/`, ...form.offers };
      if (look < LOOKS) await this.pause(15, 30);
    }
    if (refused) throw new AdapterError('error', `Mercari didn't list it. It says: ${refused}`, { accountUrl: `${this.linkOrigin}/sell/` });
    throw new AdapterError('error', "Clicked List, but couldn't find the listing on Mercari. Check your Mercari listings before trying again");
  }

  /** Opens listings one after the other, at the pace of someone looking through them, and reads what only their own page says. */
  async readDetails(ctx: PageContext, { externalIds }: ReadDetailsPayload): Promise<ReadDetailsResultInput> {
    const result = { details: [] as ListingDetailsInput[], unread: [] as string[] };
    let read = 0;
    for (const [i, externalId] of externalIds.entries()) {
      if (i) await this.pause(8, 20, ctx.signal);
      const details = (await this.pageOf(ctx, externalId, detailsInPage));
      if (details) {
        read++;
        result.details.push({ ...details, externalId });
      } else {
        result.unread.push(externalId);
        // Nothing but pages that say nothing: Mercari changed them, so don't open more.
        if (!read && result.unread.length >= 3) break;
      }
      // Saved one by one, so that none is opened twice.
      if (read && (await ctx.reportDetails?.(result.details, result.unread))) Object.assign(result, { details: [], unread: [] });
    }
    if (!read) throw new AdapterError('error', "Couldn't read the details of your listings: Mercari's page looks different than expected.");
    log(`mercari details: ${read} of ${externalIds.length} read`);
    return result;
  }

  /**
   * "Are you sure?", if Mercari asks: only a question about deactivating, and only its "Deactivate".
   * Whether the listing came down is checked next either way.
   */
  private async confirm(page: Page): Promise<void> {
    try {
      const asking = page.locator('[role=dialog]:visible, [role=alertdialog]:visible').filter({ hasText: /deactivate/i });
      const yes = asking.getByRole('button', { name: /^Deactivate$/ });
      if ((await yes.count()) === 1) await yes.click({ timeout: 5000 });
    } catch {
      // Checked next.
    }
  }

  /** Where a listing stands, from its own page: Mercari's word for it. Null when the page doesn't say, which is not the same as gone. */
  private async statusOf(ctx: PageContext, externalId: string): Promise<string | null> {
    const status = await this.pageOf(ctx, externalId, statusInPage);
    log(`mercari listing page: ${status ?? 'no word on it'}`);
    return status;
  }

  /**
   * Opens a listing's own page and waits for what `pick` makes of it. `pick` runs inside Mercari's page:
   * the page names the buyer too, and only what `pick` returns leaves it.
   */
  private async pageOf<T>(ctx: PageContext, externalId: string, pick: (id: string) => T | null): Promise<T | null> {
    const { page, signal } = ctx;
    await this.open(page, `/us/item/${externalId}/`, signal);
    const deadline = Date.now() + Math.max(PAGE_MS * this.pace, 3000);
    for (;;) {
      signal?.throwIfAborted();
      if (isSignInPage(page.url())) throw new AdapterError('auth_required', 'Mercari signed this account out.');
      const picked = (await page.evaluate(pick, externalId).catch(() => null)) as T | null;
      if (picked !== null && picked !== undefined) {
        await assertUsable(page);
        return picked;
      }
      if (Date.now() > deadline) break;
      await sleep(500, undefined, { signal }).catch(() => signal?.throwIfAborted());
    }
    await assertUsable(page);
    return null;
  }

  private async open(page: Page, path: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (let tries = 0; ; tries++) {
      try {
        await page.goto(this.origin + path, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        return;
      } catch (cause) {
        signal?.throwIfAborted();
        // After a click Mercari's page may be on its own way somewhere: let it arrive first.
        // It can take more than one step to get there, so more than once.
        if (tries >= 3 || !/interrupted by another navigation/.test(String(cause))) throw new AdapterError('transient', "Couldn't open Mercari.", { cause });
        await page.waitForLoadState('load', { timeout: 30_000 }).catch(() => {});
        await sleep(500);
      }
    }
  }

  /** Opens one list page after page, the way its own "next" link does. */
  private async readList(
    ctx: PageContext,
    reader: ListReader,
    tab: Tab,
    until: { enough(read: number): boolean; each?(page: ListPage): void },
  ): Promise<ListRead> {
    const { page, signal } = ctx;
    const items: MercariItem[] = [];
    let total: number | null = null;
    let sortBy: string | null = null;
    // A listing that goes while the list is read moves the rest up a place, past the page they would have been on.
    let steady = true;
    for (let n = 1; n <= MAX_PAGES; n++) {
      signal?.throwIfAborted();
      reader.reset();
      try {
        await page.goto(`${this.origin}${MY_LISTINGS}/${tab}/${n > 1 ? `?page=${n}` : ''}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      } catch (cause) {
        signal?.throwIfAborted();
        throw new AdapterError('transient', "Couldn't open Mercari.", { cause });
      }
      const got = await this.waitFor(ctx, reader, n, tab);
      await assertUsable(page, got.items.map((i) => i.name));
      items.push(...got.items);
      if (n > 1 && got.total !== total) steady = false;
      total = got.total;
      sortBy = got.sortBy ?? sortBy;
      until.each?.(got);
      // Without a word on what follows, a page that isn't full is the last.
      const last = got.hasNext === false || !got.items.length || (got.hasNext === null && got.total !== null && items.length >= got.total);
      if (last) return { items, total, sortBy, stopped: false, proven: steady && got.hasNext === false && total !== null && new Set(items.map((i) => i.id)).size === total };
      if (until.enough(items.length)) return { items, total, sortBy, stopped: true, proven: false };
      await this.pause(3, 7, signal);
    }
    return { items, total, sortBy, stopped: true, proven: false };
  }

  /** The listings of the page that is open, once Mercari's page has them. */
  private async waitFor(ctx: PageContext, reader: ListReader, n: number, tab: Tab): Promise<ListPage> {
    const { page, signal } = ctx;
    const deadline = Date.now() + PAGE_MS;
    for (;;) {
      signal?.throwIfAborted();
      if (isSignInPage(page.url())) throw new AdapterError('auth_required', 'Mercari signed this account out.');
      if (reader.objection) throw new AdapterError('rate_limited', `Mercari asked to slow down (${reader.objection}).`, { retryAfterSeconds: 6 * 3600 });
      await reader.addKept(page);
      const got = reader.page(n, tab);
      if (got) {
        // What is on the page itself agrees, or will in a moment.
        await this.pause(1, 2, signal);
        return got;
      }
      if (Date.now() > deadline) break;
      await sleep(500, undefined, { signal }).catch(() => signal?.throwIfAborted());
    }
    // Say why, where the page does.
    await assertUsable(page);
    if (reader.unreadable) throw reader.different();
    throw new AdapterError('transient', "Mercari didn't show your listings.", { retryAfterSeconds: 1800 });
  }

  private async pause(minSeconds: number, maxSeconds: number, signal?: AbortSignal): Promise<void> {
    const seconds = minSeconds + Math.random() * (maxSeconds - minSeconds);
    await sleep(seconds * 1000 * this.pace, undefined, { signal }).catch(() => signal?.throwIfAborted());
  }
}

/** A title as one would compare it: no odd spaces, any case. */
/** Where Mercari goes once a new listing is up. */
const CONFIRMED = /^\/sell\/confirmation\/(m\d+)\/?$/;
/** Still on the form for a new listing, not on what follows it. */
const onForm = (url: URL) => url.pathname.startsWith('/sell') && !CONFIRMED.test(url.pathname);

const squash = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

/** Mercari's word for where a listing stands. Runs inside Mercari's page, so it stands alone. */
function statusInPage(id: string): string | null {
  type Kept = Record<string, Record<string, unknown>>;
  const cache = (window as unknown as { __APOLLO_CLIENT__?: { cache?: { extract?: () => Kept } } }).__APOLLO_CLIENT__?.cache?.extract?.();
  const kept = cache?.ROOT_QUERY?.[`item(${JSON.stringify({ id })})`] as { __ref?: string } | undefined;
  const item = (kept?.__ref ? cache?.[kept.__ref] : kept) as Record<string, unknown> | undefined;
  return item?.id === id && typeof item.status === 'string' ? item.status : null;
}

/**
 * What a listing's own page says beyond the list. Runs inside Mercari's page, so it stands alone: nothing
 * from this file is there. It names what it takes, and takes nothing about people.
 */
function detailsInPage(id: string): Omit<ListingDetailsInput, 'externalId'> | null {
  type Kept = Record<string, Record<string, unknown>>;
  const cache = (window as unknown as { __APOLLO_CLIENT__?: { cache?: { extract?: () => Kept } } }).__APOLLO_CLIENT__?.cache?.extract?.();
  const kept = cache?.ROOT_QUERY?.[`item(${JSON.stringify({ id })})`] as { __ref?: string } | undefined;
  const item = (kept?.__ref ? cache?.[kept.__ref] : kept) as Record<string, unknown> | undefined;
  if (!cache || item?.id !== id) return null;
  const of = (v: unknown): Record<string, unknown> | undefined => {
    const ref = (v as { __ref?: string } | null)?.__ref;
    return (ref ? cache[ref] : v && typeof v === 'object' ? v : undefined) as Record<string, unknown> | undefined;
  };
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const name = (v: unknown, max = 200) => text(of(v)?.name, max);
  if (typeof item.description !== 'string') return null;
  const category = of(item.itemCategory);
  const path = [...(Array.isArray(item.itemCategoryHierarchy) ? item.itemCategoryHierarchy : []), item.itemCategory].map((c) => name(c)).filter((c): c is string => !!c);
  const photos = (Array.isArray(item.photos) ? item.photos : [])
    .map((p) => (typeof p === 'string' ? p : (of(p)?.imageUrl ?? of(p)?.thumbnail)))
    .filter((u): u is string => typeof u === 'string' && /^https:\/\//.test(u))
    .map((u) => u.split('?')[0]!);
  const brand = name(item.brand);
  const attributes = Object.fromEntries(
    Object.entries({ 'Shipping paid by': name(item.shippingPayer), 'Shipping weight': name(item.shippingClass), Color: name(item.color) }).filter((e): e is [string, string] => !!e[1]),
  );
  const created = typeof item.created === 'number' && item.created > 0 ? new Date(item.created * 1000).toISOString() : undefined;
  const out: Omit<ListingDetailsInput, 'externalId'> = { photoUrls: [...new Set(photos)].slice(0, 50) };
  const description = text(item.description, 100_000);
  const condition = name(item.itemCondition);
  const size = name(item.itemSize, 100);
  if (description) out.description = description;
  if (condition) out.condition = condition;
  if (brand && !/^no brand/i.test(brand)) out.brand = brand;
  if (size) out.size = size;
  if (path.length) out.category = [...new Set(path)].join(' > ').slice(0, 500);
  if (category?.id !== undefined && category.id !== null) out.categoryId = String(category.id).slice(0, 100);
  if (created) out.listedAt = created;
  if (Object.keys(attributes).length) out.attributes = attributes;
  return out;
}

/** A listing can move to the next page while the list is read. */
function unique(items: MercariItem[]): MercariItem[] {
  return [...new Map(items.map((i) => [i.id, i])).values()];
}
