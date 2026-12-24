import { setTimeout as sleep } from 'node:timers/promises';
import {
  AdapterError,
  type CheckSalesPayload,
  type CheckSalesResultInput,
  type DelistPayload,
  type DelistResult,
  type ImportListingsPayload,
  type ImportListingsResultInput,
  type ListingDetailsInput,
  type ReadDetailsPayload,
  type ReadDetailsResultInput,
} from '@openvend/contract';
import type { BrowserAdapter, PageContext } from '../adapter.js';
import { DetailsCollector } from './details.js';
import { ListingCollector } from './listings.js';
import type { PageData } from './page-data.js';
import { assertUsable, isInterrupted, sessionUser } from './session.js';

/** Thousands of listings take a while at reading pace, but a visit has to end some time. */
const MAX_VISIT_MS = 90 * 60_000;
/** A listing arrives in pieces. Wait this long after the last one before saving it. */
const SETTLE_MS = 5000;
/** Listings per save, as many as the server takes at once. */
const MAX_PART = 500;

const YOUR_LISTINGS = '/marketplace/you/selling';

/**
 * Facebook Marketplace. It opens "Your listings" or a listing, scrolls, and reads. The one thing it clicks is
 * "Mark as sold", and the questions that follow. It never signs in (a person does, see sign-in.ts).
 */
export class FacebookAdapter implements BrowserAdapter {
  readonly id = 'facebook';
  readonly jobTypes = ['import_listings', 'check_sales', 'delist', 'read_details'] as const;

  constructor(
    private readonly origin = 'https://www.facebook.com',
    /** Pauses between steps, shortened in tests. */
    private readonly pace = 1,
  ) {}

  get signInUrl(): string {
    return `${this.origin}/`;
  }

  async signedInUser({ context, page }: PageContext): Promise<string | null> {
    return isInterrupted(page.url()) ? null : sessionUser(context, this.origin);
  }

  async importListings(ctx: PageContext, payload: ImportListingsPayload): Promise<ImportListingsResultInput> {
    const collector = new ListingCollector();
    const save = async () => {
      if (!ctx.report) return;
      const fresh = collector.take(SETTLE_MS * this.pace);
      while (fresh.length) {
        const part = fresh.splice(0, MAX_PART);
        if (!(await ctx.report(part, collector.size))) return collector.putBack([...part, ...fresh]);
      }
    };
    const end = await this.read(ctx, collector, {
      enough: () => collector.size >= (payload.maxListings ?? Infinity),
      everySoOften: save,
    }).catch(async (err: unknown) => {
      // Keep what was read before Facebook objected or someone needed the browser.
      await save();
      throw err;
    });
    return {
      listings: collector.take(),
      scanned: collector.size,
      reachedEnd: end !== 'stopped',
      // Never claim to have seen them all. If Facebook changes how later listings load, the ones
      // we miss would be marked as ended, and a live listing OpenVend believes is gone can sell twice.
      complete: end === 'no listings',
    };
  }

  /** Facebook has no orders for local sales: a listing that turned "sold" is the sale. */
  async checkSales(ctx: PageContext, payload: CheckSalesPayload): Promise<CheckSalesResultInput> {
    const checkedUntil = new Date().toISOString();
    const collector = new ListingCollector();
    const active = new Set(payload.activeExternalIds);
    const unseen = new Set(active);
    await this.read(ctx, collector, {
      enough: () => {
        for (const id of unseen) if (collector.has(id)) unseen.delete(id);
        return !unseen.size || collector.size >= (payload.maxListings ?? Infinity);
      },
    });
    return {
      statusUpdates: collector.listings
        .filter((l) => active.has(l.externalId) && l.status === 'sold')
        .map((l) => ({ externalId: l.externalId, status: l.status })),
      checkedUntil,
    };
  }

  /**
   * Mark the listing sold, which hides it from buyers and can be undone. Buttons only name the
   * title, so with two listings of the same title a person has to do it.
   */
  async delist(ctx: PageContext, { externalId, maxListings }: DelistPayload): Promise<DelistResult> {
    const { page, signal } = ctx;
    const until = (c: ListingCollector) => ({ enough: () => c.has(externalId) || c.size >= (maxListings ?? Infinity) });
    const before = new ListingCollector();
    const end = await this.read(ctx, before, until(before));
    if (end === 'no listings') return { outcome: 'already_ended', message: 'There are no listings on Facebook' };
    const listing = before.get(externalId);
    if (!listing) throw new AdapterError('not_found', `It isn't among the ${before.size} listings OpenVend looked through`);
    if (listing.status === 'sold') return { outcome: 'sold', message: 'It was already marked sold on Facebook' };

    const sameTitle = before.listings.filter((l) => squash(l.title) === squash(listing.title) && l.status !== 'sold');
    const button = page.getByRole('button', { name: `Mark as sold ${squash(listing.title)}`, exact: true });
    if (sameTitle.length > 1 || (await button.count()) > 1) {
      throw new AdapterError('error', 'You have more than one Facebook listing with this title');
    }
    if (!(await button.count())) throw new AdapterError('error', `Facebook doesn't offer "Mark as sold" for it`);
    await button.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await this.pause(1.5, 3.5, signal);
    ctx.acting?.();
    await button.click({ timeout: 10_000 });
    await this.pause(2, 4);
    await this.answerQuestions(page);
    // Facebook's own reply to the click. The page shown again is better proof, but may leave out sold ones.
    const saidSold = before.get(externalId)?.status === 'sold';

    await this.pause(2, 4);
    const after = new ListingCollector();
    await this.read(ctx, after, until(after), { fromHome: false });
    const now = after.get(externalId)?.status;
    if (now === 'sold' || (now === undefined && saidSold)) return { outcome: 'ended', message: 'Marked as sold' };
    throw new AdapterError('transient', "Clicked \"Mark as sold\", but Facebook doesn't show it as sold");
  }

  /** "Did you sell this item?" The listing is sold by now, so not getting through this is fine. */
  private async answerQuestions(page: PageContext['page']): Promise<void> {
    const dialog = page.getByRole('dialog').last();
    const quick = { timeout: 5000 };
    try {
      const elsewhere = dialog.getByRole('radio', { name: 'Yes, sold elsewhere' });
      if (await elsewhere.isVisible()) {
        await elsewhere.check(quick);
        await this.pause(1, 2.5);
        await dialog.getByRole('button', { name: 'Next' }).click(quick);
        await this.pause(2, 4);
      }
      const close = dialog.getByRole('button', { name: /^(Done|Close|Skip|Not now)$/ }).first();
      if (await close.isVisible()) await close.click(quick);
    } catch {
      // Whether it worked is checked next.
    }
  }

  /** Open listings one after the other, at the pace of someone looking through them. */
  async readDetails(ctx: PageContext, { externalIds }: ReadDetailsPayload): Promise<ReadDetailsResultInput> {
    const { page, signal } = ctx;
    const result = { details: [] as ListingDetailsInput[], unread: [] as string[] };
    let read = 0;
    let strange = 0;
    await this.open(page, '/');
    await this.pause(3, 7, signal);
    await this.check(ctx);
    for (const [i, externalId] of externalIds.entries()) {
      if (i) await this.pause(15, 45, signal);
      const details = await this.readOne(ctx, externalId);
      if (typeof details === 'object') {
        read++;
        result.details.push(details);
      } else {
        if (details === 'strange') strange++;
        result.unread.push(externalId);
      }
      // Nothing but pages we can't make sense of: Facebook changed them, so don't open more.
      if (!read && strange >= 3) break;
      // Saved one by one, so that none is opened twice. The unread wait until it's clear whose fault it is.
      if (read && (await ctx.reportDetails?.(result.details, result.unread))) Object.assign(result, { details: [], unread: [] });
    }
    if (!read && strange) {
      throw new AdapterError('error', "Couldn't read the details of your listings: Facebook's page looks different than expected.");
    }
    return result;
  }

  private async readOne(ctx: PageContext, externalId: string): Promise<ListingDetailsInput | 'gone' | 'strange'> {
    const { page, signal } = ctx;
    const collector = new DetailsCollector(externalId);
    const stop = collector.listen(page);
    try {
      await this.open(page, `/marketplace/item/${externalId}/`);
      await this.pause(4, 8, signal);
      await collector.addPage(page);
      // Down to the description and back, while the rest arrives.
      for (let i = 0; i < 3; i++) {
        await page.mouse.wheel(0, 200 + Math.random() * 300);
        await this.pause(1.5, 4, signal);
      }
      const { details } = collector;
      await this.check(ctx, collector, details?.description);
      if (!new URL(page.url()).pathname.includes(`/${externalId}`)) return 'gone';
      if (!details) return (await page.getByText(/isn't available/i).count()) ? 'gone' : 'strange';
      const canMarkSold = (await page.getByRole('button', { name: /^Mark as sold/ }).count()) > 0;
      return { ...details, canMarkSold };
    } finally {
      stop();
    }
  }

  /** Throws when the visit has to stop. `own`: text of the seller's that isn't Facebook speaking. */
  private async check({ context, page, signal }: PageContext, data?: PageData, own?: string): Promise<void> {
    signal?.throwIfAborted();
    if (data?.objection) throw new AdapterError('checkpoint', `Facebook asked to slow down (${data.objection}).`);
    await assertUsable(context, page, this.origin, own);
  }

  /**
   * Scroll down "Your listings" until there is enough, or no more. The page can only be read from
   * the top, so going further means passing the listings that were read before.
   */
  private async read(
    ctx: PageContext,
    collector: ListingCollector,
    until: { enough(): boolean; everySoOften?(): Promise<void> },
    { fromHome = true } = {},
  ): Promise<'end' | 'stopped' | 'no listings'> {
    const { page, signal } = ctx;
    collector.listen(page);
    const check = () => this.check(ctx, collector);

    // The home page first, then Marketplace, like a person would.
    if (fromHome) {
      await this.open(page, '/');
      await this.pause(3, 7, signal);
      await check();
    }
    await this.open(page, YOUR_LISTINGS);
    await this.pause(4, 8, signal);
    await check();
    // Another page may carry some listings too, and would pass for all of them.
    if (new URL(page.url()).pathname.replace(/\/$/, '') !== YOUR_LISTINGS) {
      throw new AdapterError('error', "Couldn't read your listings: Facebook opened a different page.");
    }
    await collector.addPage(page);

    // At the end, the page stops growing. Look a few times: the next listings may be slow to load.
    const deadline = Date.now() + MAX_VISIT_MS;
    let height = 0;
    let known = 0;
    let quiet = 0;
    for (let i = 1; quiet < 4; i++) {
      if (collector.size && until.enough()) break;
      if (Date.now() > deadline) break;
      const now = await page.evaluate(() => document.body.scrollHeight);
      quiet = now === height && collector.size === known && (await atBottom(page)) ? quiet + 1 : 0;
      height = now;
      known = collector.size;
      await page.mouse.wheel(0, 500 + Math.random() * 500);
      await (quiet ? this.pause(3, 6, signal) : this.pause(1.5, 3.5, signal));
      if (collector.objection || isInterrupted(page.url())) await check();
      if (i % 5 === 0) await until.everySoOften?.();
      // Reads the whole page's text, so not after every step.
      if (i % 15 === 0) await check();
    }
    await check();

    if (!collector.size) {
      // Tell "no listings" from "Facebook changed the page": the second must not look like
      // every listing ended.
      const empty = await page.getByText('When you start selling, your listings will appear here').isVisible();
      if (!empty) throw new AdapterError('error', "Couldn't read your listings: Facebook's page looks different than expected.");
      return 'no listings';
    }
    return quiet >= 4 ? 'end' : 'stopped';
  }

  private async open(page: PageContext['page'], path: string): Promise<void> {
    try {
      await page.goto(this.origin + path, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    } catch (cause) {
      throw new AdapterError('transient', "Couldn't open Facebook.", { cause });
    }
  }

  private async pause(minSeconds: number, maxSeconds: number, signal?: AbortSignal): Promise<void> {
    const seconds = minSeconds + Math.random() * (maxSeconds - minSeconds);
    await sleep(seconds * 1000 * this.pace, undefined, { signal }).catch(() => signal?.throwIfAborted());
  }
}

/** Spaces as the browser reads them out in a button's name. */
const squash = (title: string) => title.replace(/\s+/g, ' ').trim();

const atBottom = (page: PageContext['page']) =>
  page.evaluate(() => window.scrollY + window.innerHeight >= document.body.scrollHeight - 2);
