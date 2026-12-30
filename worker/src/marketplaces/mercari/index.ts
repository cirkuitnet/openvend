import { setTimeout as sleep } from 'node:timers/promises';
import {
  AdapterError,
  type CheckSalesPayload,
  type CheckSalesResultInput,
  type ExternalSaleInput,
  type ImportListingsPayload,
  type ImportListingsResultInput,
} from '@openvend/contract';
import type { Page } from 'playwright';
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
 * Mercari. It opens the seller's own lists page by page and reads what Mercari's page loads for them. It
 * changes nothing there, and it never signs in (a person does, see sign-in.ts).
 */
export class MercariAdapter implements BrowserAdapter {
  readonly id = 'mercari';
  readonly jobTypes = ['import_listings', 'check_sales'] as const;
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

/** A listing can move to the next page while the list is read. */
function unique(items: MercariItem[]): MercariItem[] {
  return [...new Map(items.map((i) => [i.id, i])).values()];
}
