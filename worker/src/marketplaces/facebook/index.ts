import { setTimeout as sleep } from 'node:timers/promises';
import {
  AdapterError,
  type CheckSalesPayload,
  type CheckSalesResultInput,
  type DelistPayload,
  type DelistResult,
  type ExternalListingInput,
  type ImportListingsPayload,
  type ImportListingsResultInput,
  type ListingDetailsInput,
  type PostListingPayload,
  type PostListingResult,
  type ReadDetailsPayload,
  type RenewListingsResult,
  type ReadDetailsResultInput,
  type RenewListingsPayload,
  type RenewListingsResultInput,
} from '@openvend/contract';
import type { Locator } from 'playwright';
import { log } from '../../log.js';
import type { BrowserAdapter, PageContext } from '../adapter.js';
import { CoverKeeper } from './covers.js';
import { CREATE_ITEM, CreateForm } from './create.js';
import { DASHBOARD, DashboardCollector } from './dashboard.js';
import { DetailsCollector } from './details.js';
import { ListingCollector } from './listings.js';
import type { PageData } from './page-data.js';
import { RENEW_LISTINGS, RenewCollector, RenewWindow } from './renew.js';
import { assertUsable, isInterrupted, sessionUser } from './session.js';

/** Thousands of listings take a while at reading pace, but a visit has to end some time. */
const MAX_VISIT_MS = 90 * 60_000;
/** A listing arrives in pieces. Wait this long after the last one before saving it. */
const SETTLE_MS = 5000;
/** Listings per save, as many as the server takes at once. */
const MAX_PART = 500;
/** Photos to hand over at once. */
const COVERS = 20;

/** How far down the list to look for a listing that just went up. New ones come first. */
const RECENT = 40;
/** Looks at the list before giving up on finding it. */
const LOOKS = 3;

/** After this many in a row that wouldn't renew, leave the rest for another day. */
const MISSES = 2;

/** How often to look again when nothing new shows up: at the end of the list, while there may be more, and when the page won't scroll. */
const LOOKS_AT_END = { sure: 4, unsure: 8, stuck: 20 };

const ALREADY_SOLD: DelistResult = { outcome: 'sold', message: 'It was already marked sold on Facebook' };
const GONE: DelistResult = { outcome: 'already_ended', message: 'It was already gone from Facebook' };
const MARKED_SOLD: DelistResult = { outcome: 'ended', message: 'Marked as sold' };
const NOT_SHOWN_SOLD = () => new AdapterError('transient', "Clicked \"Mark as sold\", but Facebook doesn't show it as sold");

const YOUR_LISTINGS = '/marketplace/you/selling';
/** Facebook's own filters for what is for sale. It has one at a time. */
const UNSOLD = [
  { only: '?state=LIVE&status[0]=IN_STOCK', pending: false },
  { only: '?state=LIVE&status[0]=PENDING', pending: true },
];
const ALL = [{ only: '', pending: undefined }];
/** And for "Sold & out of stock", with what was listed last first. */
const SOLD = '?state=LIVE&status[0]=OUT_OF_STOCK';

/** How many sold listings to go through for those that aren't for sale any more. */
const MAX_SOLD = 1000;

/** How reading the list ended: at its end, by a limit of ours, or because Facebook stopped loading. */
type ReadEnd = 'end' | 'stopped' | 'stuck' | 'no listings';

/** For the log: the names of a page's buttons that act on a listing. Only the first words, without titles. */
async function actionsOn(page: PageContext['page']): Promise<string> {
  const names = await page
    .getByRole('button')
    .evaluateAll((all) => all.map((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim()))
    .catch(() => [] as string[]);
  const known = names.flatMap((name) => /^(re-?new|re-?list|delete & relist|boost|bump|mark as|edit|more|manage|confirm|continue|next)\b( (listing|item|sold|pending|available|options))*/i.exec(name)?.[0] ?? []);
  return `buttons: ${[...new Set(known)].join(', ') || 'none known'}`;
}

/**
 * Facebook Marketplace. It opens "Your listings" or a listing, scrolls, and reads. It clicks "Mark as sold"
 * and the questions that follow, clicks "Renew", and fills in the form for a new listing, where someone switched
 * that on. It never signs in (a person does, see sign-in.ts).
 */
export class FacebookAdapter implements BrowserAdapter {
  readonly id = 'facebook';
  readonly jobTypes = ['import_listings', 'check_sales', 'delist', 'post_listing', 'read_details', 'renew_listings'] as const;

  constructor(
    private readonly origin = 'https://www.facebook.com',
    /** Pauses between steps, shortened in tests. */
    private readonly pace = 1,
    /** Where people open their listings. */
    private readonly linkOrigin?: string,
  ) {}

  get signInUrl(): string {
    return `${this.origin}/`;
  }

  async signedInUser({ context, page }: PageContext): Promise<string | null> {
    return isInterrupted(page.url()) ? null : sessionUser(context, this.origin);
  }

  async importListings(ctx: PageContext, payload: ImportListingsPayload): Promise<ImportListingsResultInput> {
    const collector = new ListingCollector(this.linkOrigin);
    const dashboard = await this.readDashboard(ctx);
    // Sold ones are read too unless they are left out, and they aren't in that number.
    const expected = payload.unsoldOnly ? dashboard.exact || null : null;
    const covers = new CoverKeeper(new Set(payload.knownExternalIds));
    const save = async () => {
      if (!ctx.report) return true;
      const fresh = collector.take(SETTLE_MS * this.pace);
      while (fresh.length) {
        const part = fresh.splice(0, MAX_PART);
        if (!(await ctx.report(part, collector.size, expected))) {
          collector.putBack([...part, ...fresh]);
          return false;
        }
        covers.saved(part);
      }
      while (ctx.reportCovers && !covers.refused) {
        const some = covers.take(COVERS);
        if (!some.length) break;
        // Not worth holding up the import for, a second time.
        covers.refused = !(await ctx.reportCovers(some));
        if (!covers.refused) covers.sent += some.length;
      }
      return true;
    };
    const until = {
      enough: () => collector.size >= (payload.maxListings ?? Infinity),
      everySoOften: async () => void (await save()),
    };
    let end: ReadEnd = 'no listings';
    let confirmed = true;
    const stopListening = collector.listen(ctx.page);
    const stopKeeping = covers.listen(ctx.page);
    try {
      for (const [i, { only, pending }] of (payload.unsoldOnly ? UNSOLD : ALL).entries()) {
        collector.startList(pending);
        const here = await this.read(ctx, collector, until, { fromHome: false, only, listening: true }).catch((err: unknown) => {
          // Not worth losing the big list for.
          if (!i || !(err instanceof AdapterError) || err.code !== 'error') throw err;
          log(`facebook pending listings: ${err.message}`);
          return 'unread' as const;
        });
        // The big list was read by then.
        if (here === 'unread' || (here === 'stuck' && i)) {
          confirmed = false;
          break;
        }
        // An empty list doesn't count its pages: the dashboard has to agree.
        if (here === 'end' ? collector.more !== false : here === 'no listings' && !i) confirmed = false;
        if (here !== 'no listings') end = here;
        if (here === 'stopped' || here === 'stuck') break;
      }
    } catch (err) {
      // Keep what was read before Facebook objected or someone needed the browser.
      await save();
      throw err;
    } finally {
      stopKeeping();
      stopListening();
    }
    await save();
    log(`facebook covers: ${covers.sent} of ${collector.size} listings, the rest is downloaded`);
    if (collector.unclear) {
      throw new AdapterError('error', "Couldn't tell which of your listings are sold: Facebook's page looks different than expected.");
    }
    const { active, exact } = dashboard;
    if (end === 'end' || end === 'no listings') {
      const found = collector.count('active');
      if (end === 'no listings') confirmed = active === 0;
      // With more than that, the number isn't what it seems, and proves nothing.
      else if (exact !== null && found === exact) confirmed = true;
      // A few may have sold since.
      if (active !== null && active - found - collector.count('unknown') > Math.max(3, active * 0.2)) end = 'stuck';
    }
    if (end === 'stuck') {
      for (let i = 0; i < 3 && !(await save()); i++) await this.pause(5, 10, ctx.signal);
      // After that, a person has to say whether it's all.
      if (!ctx.lastTry) {
        throw new AdapterError('transient', `Facebook stopped loading your listings after the first ${collector.size}. There are more.`, { retryAfterSeconds: 1800 });
      }
      confirmed = false;
    }
    const gone = end === 'end' && payload.unsoldOnly ? (payload.activeExternalIds ?? []).filter((id) => !collector.has(id)) : [];
    const sold = gone.length ? await this.findSold(ctx, new Set(gone)) : [];
    return {
      listings: [...collector.take(), ...sold],
      scanned: collector.size,
      reachedEnd: end !== 'stopped',
      confirmed,
      // Never claim to have seen them all. If Facebook changes how later listings load, the ones
      // we miss would be marked as ended, and a live listing OpenVend believes is gone can sell twice.
      // With only a part of them asked for, the missing ones may have sold.
      complete: end === 'no listings' && !payload.unsoldOnly,
    };
  }

  /** Which of these listings are sold. The hourly check only knows the newest of the sold ones. */
  private async findSold(ctx: PageContext, wanted: ReadonlySet<string>): Promise<ExternalListingInput[]> {
    const found = new ListingCollector(this.linkOrigin);
    const left = new Set(wanted);
    const enough = () => {
      for (const id of left) if (found.has(id)) left.delete(id);
      return !left.size || found.size >= MAX_SOLD;
    };
    try {
      await this.read(ctx, found, { enough }, { fromHome: false, only: SOLD });
    } catch (err) {
      // What is for sale was read, which is what this visit was for.
      if (!(err instanceof AdapterError) || err.code !== 'error') throw err;
      log(`facebook sold listings: ${err.message}`);
    }
    const sold = found.listings.filter((l) => wanted.has(l.externalId) && l.status === 'sold');
    log(`facebook no longer for sale: ${wanted.size}, of which sold: ${sold.length}`);
    return sold;
  }

  /** From the home page to the seller dashboard, which counts the listings. Going on without it is fine. */
  private async readDashboard(ctx: PageContext): Promise<DashboardCollector> {
    const { page, signal } = ctx;
    const dashboard = new DashboardCollector();
    const stop = dashboard.listen(page);
    try {
      await this.open(page, '/');
      await this.pause(3, 7, signal);
      await this.check(ctx, dashboard);
      await this.open(page, `${DASHBOARD}/`);
      await this.pause(4, 8, signal);
      await dashboard.addPage(page);
      await this.check(ctx, dashboard);
    } finally {
      stop();
    }
    log(`facebook dashboard: ${dashboard.active ?? 'no number'} active${dashboard.active !== null && dashboard.exact === null ? ' or more' : ''}`);
    return dashboard;
  }

  /**
   * Facebook has no orders for local sales: a listing that turned "sold" is the sale. Those are together
   * under Facebook's filter for them, so the same number of listings reaches much further back there.
   */
  async checkSales(ctx: PageContext, payload: CheckSalesPayload): Promise<CheckSalesResultInput> {
    const checkedUntil = new Date().toISOString();
    const active = new Set(payload.activeExternalIds);
    const max = payload.maxListings ?? Infinity;
    const sales = (c: ListingCollector) =>
      c.listings.filter((l) => active.has(l.externalId) && l.status === 'sold').map((l) => ({ externalId: l.externalId, status: l.status }));

    // With nothing up there is no sale to find, only the sign-in to check.
    const sold = active.size ? await this.readSold(ctx, max) : null;
    if (sold) {
      const statusUpdates = sales(sold.collector);
      if (sold.proven) return { statusUpdates, checkedUntil };
      // A sale that was found goes first. Without one, look at the other list.
      if (statusUpdates.length) return { statusUpdates, checkedUntil: payload.since };
    }

    const collector = new ListingCollector(this.linkOrigin);
    const unseen = new Set(active);
    const end = await this.read(
      ctx,
      collector,
      {
        enough: () => {
          for (const id of unseen) if (collector.has(id)) unseen.delete(id);
          return !unseen.size || collector.size >= max;
        },
      },
      { fromHome: !active.size },
    );
    const statusUpdates = sales(collector);
    const pending = Object.fromEntries(
      collector.listings.flatMap((l) => (active.has(l.externalId) && l.pending !== undefined ? [[l.externalId, l.pending]] : [])),
    );
    // Facebook didn't say that this is all, and it is far less than there was.
    const short = end === 'end' && collector.more === null && collector.size < Math.min(active.size, max) * 0.8;
    const partly = end === 'stuck' || short || (end === 'no listings' && active.size > 0);
    if (partly && !statusUpdates.length) throw stalled(collector);
    return { statusUpdates, pending, checkedUntil: partly ? payload.since : checkedUntil };
  }

  /**
   * The list of what sold. Null when it says nothing: it is empty, unreadable or full of other
   * listings, which is also how it would look if Facebook changed the filter. Proven when it was
   * read as far as asked, or Facebook says that it ends there.
   */
  private async readSold(ctx: PageContext, max: number): Promise<{ collector: ListingCollector; proven: boolean } | null> {
    const collector = new ListingCollector(this.linkOrigin);
    let filtered = true;
    const enough = () => {
      // An ad for one that is up may be on the page too.
      if (collector.size > 5 && collector.count('sold') < collector.size / 2) filtered = false;
      return !filtered || collector.size >= max;
    };
    let end: ReadEnd;
    try {
      end = await this.read(ctx, collector, { enough }, { only: SOLD });
    } catch (err) {
      if (!(err instanceof AdapterError) || err.code !== 'error') throw err;
      log(`facebook sold listings: ${err.message}`);
      return null;
    }
    const full = enough();
    if (end === 'no listings' || !filtered || !collector.count('sold')) return null;
    return { collector, proven: full || (end === 'end' && collector.more === false) };
  }

  /**
   * Mark the listing sold, which hides it from buyers and can be undone. Its own page has a button
   * for that, wherever it is in the list. Without one, look for it among "Your listings".
   */
  async delist(ctx: PageContext, payload: DelistPayload): Promise<DelistResult> {
    const { page, signal } = ctx;
    const { externalId } = payload;
    await this.open(page, '/');
    await this.pause(3, 7, signal);
    await this.check(ctx);
    let { state, button } = await this.ownPage(ctx, externalId);
    if (state === 'gone') {
      // Once could be a hiccup.
      await this.pause(10, 20, signal);
      ({ state, button } = await this.ownPage(ctx, externalId));
      if (state === 'gone') return GONE;
    }
    if (state === 'sold') return ALREADY_SOLD;
    if (state !== 'unsold') return this.delistFromList(ctx, payload);

    await button.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await this.pause(1.5, 3.5, signal);
    ctx.acting?.();
    await button.click({ timeout: 10_000 });
    await this.pause(2, 4);
    await this.answerQuestions(page);
    await this.pause(2, 4);
    const now = await this.ownPage(ctx, externalId);
    if (now.state === 'sold') return MARKED_SOLD;
    // Its page may not say. The list does, if it's near the top.
    if (now.state === 'unclear') {
      const list = new ListingCollector(this.linkOrigin);
      await this.read(ctx, list, { enough: () => list.has(externalId) || list.size >= (payload.maxListings ?? Infinity) }, { fromHome: false });
      if (list.get(externalId)?.status === 'sold') return MARKED_SOLD;
    }
    throw NOT_SHOWN_SOLD();
  }

  /** Opens a listing's own page, to see whether it is sold. It is gone only if Facebook says so: another page, or one that has changed, is unclear. */
  private async ownPage(ctx: PageContext, externalId: string): Promise<{ state: 'sold' | 'unsold' | 'gone' | 'unclear'; button: Locator }> {
    const { page, signal } = ctx;
    const button = page.getByRole('button', { name: /^Mark as sold/ });
    const details = new DetailsCollector(externalId);
    const listing = new ListingCollector(this.linkOrigin);
    const stops = [details.listen(page), listing.listen(page)];
    try {
      await this.open(page, `/marketplace/item/${externalId}/`);
      await this.pause(4, 8, signal);
      await details.addPage(page);
      await listing.addPage(page);
      await this.check(ctx, listing, details.details?.description);
      const url = new URL(page.url());
      if (!url.pathname.includes(`/${externalId}`)) {
        const gone = url.searchParams.has('unavailable_product');
        log(`facebook listing page: opened a different one, ${url.pathname.startsWith('/marketplace') ? 'in Marketplace' : 'elsewhere'}${gone ? ' (unavailable)' : ''}`);
        return { state: gone ? 'gone' : 'unclear', button };
      }
      const available = page.getByRole('button', { name: /^Mark as available/ });
      const notThere = page.getByText(/listing isn.t available|listing is no longer available/i);
      // The buttons may come later than the rest.
      await button.or(available).or(notThere).first().waitFor({ timeout: Math.max(20_000 * this.pace, 500) }).catch(() => {});
      const [unsold, sold] = await Promise.all([button.count(), available.count()]);
      // With several, there is no telling whose they are.
      if (unsold === 1 && !sold) return { state: 'unsold', button };
      if (!unsold && (sold === 1 || listing.get(externalId)?.status === 'sold')) return { state: 'sold', button };
      if (!unsold && !sold && !details.details && !listing.has(externalId) && (await notThere.count())) return { state: 'gone', button };
      const visible = (await Promise.all((await button.all()).map((b) => b.isVisible()))).filter(Boolean).length;
      log(`facebook listing page: unclear, ${unsold} "Mark as sold" (${visible} visible), ${sold} "Mark as available", the data says ${listing.get(externalId)?.status ?? 'nothing'}`);
      return { state: 'unclear', button };
    } finally {
      for (const stop of stops) stop();
    }
  }

  /** Buttons there only name the title, so with two listings of the same title a person has to do it. */
  private async delistFromList(ctx: PageContext, { externalId, maxListings }: DelistPayload): Promise<DelistResult> {
    const { page, signal } = ctx;
    const until = (c: ListingCollector) => ({ enough: () => c.has(externalId) || c.size >= (maxListings ?? Infinity) });
    const before = new ListingCollector(this.linkOrigin);
    const end = await this.read(ctx, before, until(before), { fromHome: false });
    // It was up a moment ago. Believing that it's gone could sell it twice, so a person has a look.
    if (end === 'no listings') throw new AdapterError('not_found', 'Facebook shows no listings at all');
    const listing = before.get(externalId);
    if (!listing && end === 'stuck') throw stalled(before);
    if (!listing) throw new AdapterError('not_found', `It isn't among the ${before.size} listings OpenVend looked through`);
    if (listing.status === 'sold') return ALREADY_SOLD;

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
    const after = new ListingCollector(this.linkOrigin);
    await this.read(ctx, after, until(after), { fromHome: false });
    const now = after.get(externalId)?.status;
    if (now === 'sold' || (now === undefined && saidSold)) return MARKED_SOLD;
    throw NOT_SHOWN_SOLD();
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

  /**
   * Put an item up. The list is the proof, before and after: a listing with this title that is there
   * already may be this very item, and only one that wasn't there before counts as the new one.
   */
  async postListing(ctx: PageContext, post: PostListingPayload): Promise<PostListingResult> {
    const { page, signal } = ctx;
    if (!ctx.publishing || !ctx.photo) throw new Error('post_listing needs a server');
    const photos: Buffer[] = [];
    for (const id of post.photoIds.slice(0, 10)) photos.push(await ctx.photo(id));

    const recent = async (collector: ListingCollector, found: () => boolean, fromHome: boolean) =>
      this.read(ctx, collector, { enough: () => found() || collector.size >= RECENT }, { fromHome });
    const title = squash(post.title).toLowerCase();
    const named = (c: ListingCollector) => c.listings.filter((l) => squash(l.title).toLowerCase() === title && l.status !== 'sold');
    const before = new ListingCollector(this.linkOrigin);
    await recent(before, () => false, true);
    if (named(before).length) throw new AdapterError('unsupported', 'You already have a Facebook listing with this title');
    // Noted now: what Facebook sends while the form is open includes the new listing.
    const known = new Set([...before.listings.map((l) => l.externalId), ...(post.knownExternalIds ?? [])]);

    // Whatever Facebook says while the form is open.
    const watch = new ListingCollector(this.linkOrigin);
    const stop = watch.listen(page);
    const own = `${post.title}\n${post.description}`;
    const check = () => this.check(ctx, watch, own);
    const pause = (min: number, max: number) => this.pause(min, max, signal);
    try {
      await this.open(page, CREATE_ITEM);
      await this.pause(4, 8, signal);
      await check();
      if (new URL(page.url()).pathname.replace(/\/$/, '') !== CREATE_ITEM) {
        throw new AdapterError('error', "Couldn't start a new listing: Facebook opened a different page.");
      }
      const form = new CreateForm(page, pause, check, Math.max(20_000 * this.pace, 1500));
      await form.fillIn(post, photos);
      const publish = await form.toPublish();
      await this.pause(2, 5, signal);
      await check();
      await ctx.publishing();
      // From here on it may be up, whatever goes wrong.
      await publish.click({ timeout: 10_000 });
      // Leaving early could cut it off. Facebook moves on by itself when it's done.
      await page.waitForURL((url) => !url.pathname.startsWith('/marketplace/create'), { timeout: Math.max(60_000 * this.pace, 3000) }).catch(() => {});
      await this.pause(4, 8);
      await check();
    } finally {
      stop();
    }

    for (let look = 1; look <= LOOKS; look++) {
      const after = new ListingCollector(this.linkOrigin);
      const fresh = () => named(after).filter((l) => !known.has(l.externalId));
      await recent(after, () => fresh().length > 0, false);
      const [listing, ...others] = fresh();
      if (others.length) throw new AdapterError('error', 'More than one new Facebook listing has this title');
      if (listing) return { externalId: listing.externalId, ...(listing.url ? { url: listing.url } : {}) };
      if (look < LOOKS) await this.pause(15, 30);
    }
    throw new AdapterError('error', 'Clicked "Publish", but the listing doesn\'t show up among yours');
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
      const buttons = await page.getByRole('button', { name: /^Mark as sold/ }).count();
      // Marking it sold needs exactly one.
      if (buttons !== 1) log(`facebook listing page: ${buttons} "Mark as sold"`);
      return { ...details, canMarkSold: buttons > 0 };
    } finally {
      stop();
    }
  }

  /**
   * Facebook has a window with listings that can be renewed, 20 at a time. What a person asked for and
   * isn't among those is tried on its own page.
   */
  async renewListings(ctx: PageContext, { wanted, others, max }: RenewListingsPayload): Promise<RenewListingsResultInput> {
    const { page, signal } = ctx;
    const answers = new RenewCollector();
    const stop = answers.listen(page);
    const left = new Set([...wanted, ...others]);
    const result = { renewed: [] as RenewListingsResult['renewed'], refused: [] as string[] };
    let done = 0;
    let misses = 0;
    // One by one, so that a visit that is cut short loses none.
    const save = async () => {
      if (!result.renewed.length && !result.refused.length) return;
      if (await ctx.reportRenewed?.(result.renewed, result.refused)) Object.assign(result, { renewed: [], refused: [] });
    };
    /** `titles`: all of the seller's that are on the page. */
    const renew = async (id: string, titles: string, click: () => Promise<boolean>) => {
      await this.pause(5, 15, signal);
      const clicked = await click();
      // A warning may be why it didn't work. If it did, that comes first.
      if (!clicked) await this.check(ctx, answers, titles);
      left.delete(id);
      const renewal = answers.renewed.get(id);
      if (clicked) {
        done++;
        misses = 0;
        result.renewed.push({ externalId: id, ...(renewal ? { renewal } : {}) });
      } else {
        misses++;
        result.refused.push(id);
      }
      await save();
      if (clicked) await this.check(ctx, answers, titles);
      if (misses >= MISSES) throw new AdapterError('error', "Facebook doesn't renew listings right now");
    };
    try {
      await this.open(page, '/');
      await this.pause(3, 7, signal);
      await this.check(ctx);
      for (;;) {
        answers.reset();
        await this.open(page, RENEW_LISTINGS);
        await this.pause(4, 8, signal);
        await answers.addPage(page);
        await this.check(ctx, answers, answers.titles);
        const window = new RenewWindow(page, answers, Math.max(15_000 * this.pace, 1500));
        const rows = await window.rows();
        const full = answers.sent >= RenewWindow.SIZE;
        const mine = rows.filter((r) => left.has(r.id));
        for (const r of [...mine.filter((r) => wanted.includes(r.id)), ...mine.filter((r) => !wanted.includes(r.id))]) {
          if (done >= max) break;
          await renew(r.id, answers.titles, () => window.renew(r));
        }
        if (done >= max) return result;
        if (!full) return { ...result, more: false };
        // The next 20 come up once these are renewed. Without any of ours among them, they never do.
        if (!mine.length) break;
      }

      const missing = wanted.some((id) => left.has(id)) ? wanted.filter((id) => left.has(id)) : done ? [] : others.slice(0, max);
      let without = 0;
      for (const id of missing) {
        // Facebook doesn't have the button there, so don't open the rest.
        if (done >= max || without >= 3) break;
        const { button, title } = await this.renewButton(ctx, id);
        if (!button) {
          without++;
          left.delete(id);
          result.refused.push(id);
          await save();
          continue;
        }
        without = 0;
        await renew(id, title, async () => {
          await button.scrollIntoViewIfNeeded({ timeout: 10_000 });
          await button.click({ timeout: 10_000 });
          const renewed = await answers.saysRenewed(id, Math.max(15_000 * this.pace, 1500));
          if (!renewed) log(`facebook listing page: no answer to "Renew", ${await actionsOn(page)}`);
          return renewed;
        });
      }
      if (without >= 3) result.refused.push(...missing.filter((id) => left.has(id)));
      return result;
    } catch (e) {
      // What was done counts, whatever came after.
      await save().catch(() => {});
      throw e;
    } finally {
      stop();
    }
  }

  /** "Renew" on a listing's own page, if Facebook has it there. `title`: what the seller wrote on that page. */
  private async renewButton(ctx: PageContext, externalId: string): Promise<{ button: Locator | null; title: string }> {
    const { page, signal } = ctx;
    const details = new DetailsCollector(externalId);
    const listing = new ListingCollector(this.linkOrigin);
    const stops = [details.listen(page), listing.listen(page)];
    try {
      await this.open(page, `/marketplace/item/${externalId}/`);
      await this.pause(4, 8, signal);
      await details.addPage(page);
      await listing.addPage(page);
      const title = listing.listings.map((l) => l.title).concat(details.details?.description ?? []).join('\n');
      await this.check(ctx, listing, title);
      // Not "Relist", which deletes the listing and posts it again.
      const button = page.getByRole('button', { name: /^Renew( listing)?$/i }).filter({ visible: true });
      const here = new URL(page.url()).pathname.includes(`/${externalId}`);
      if (here) await button.first().waitFor({ timeout: Math.max(20_000 * this.pace, 500) }).catch(() => {});
      const n = await button.count();
      if (here && n === 1) return { button, title };
      log(`facebook listing page: ${here ? `${n} "Renew"` : 'opened a different one'}, ${await actionsOn(page)}`);
      return { button: null, title };
    } finally {
      for (const stop of stops) stop();
    }
  }

  /** Throws when the visit has to stop. `own`: text of the seller's that isn't Facebook speaking. */
  private async check({ context, page, signal }: PageContext, data?: PageData, own?: string): Promise<void> {
    signal?.throwIfAborted();
    if (data?.objection) throw new AdapterError('checkpoint', `Facebook asked to slow down (${data.objection}).`);
    await assertUsable(context, page, this.origin, own, [...(data?.titlesSeen ?? [])]);
  }

  /**
   * Scroll down "Your listings" until there is enough, or no more. The page can only be read from
   * the top, so going further means passing the listings that were read before.
   */
  private async read(
    ctx: PageContext,
    collector: ListingCollector,
    until: { enough(): boolean; everySoOften?(): Promise<void> },
    {
      fromHome = true,
      /** The filter to open the page with. */
      only = '',
      /** The collector is listening to the page already. */
      listening = false,
    } = {},
  ): Promise<ReadEnd> {
    const { page, signal } = ctx;
    if (!listening) collector.listen(page);
    const before = collector.size;
    const check = () => this.check(ctx, collector);

    // The home page first, then Marketplace, like a person would.
    if (fromHome) {
      await this.open(page, '/');
      await this.pause(3, 7, signal);
      await check();
    }
    await this.open(page, YOUR_LISTINGS + only);
    await this.pause(4, 8, signal);
    // Another page may carry some listings too, and would pass for all of them.
    const right = new URL(page.url()).pathname.replace(/\/$/, '') === YOUR_LISTINGS;
    // Before the check, which has to know the titles.
    if (right) await collector.addPage(page);
    await check();
    if (!right) throw new AdapterError('error', "Couldn't read your listings: Facebook opened a different page.");

    // The wheel scrolls what is under the mouse, and the list may scroll inside the page.
    const { x, y } = await page.evaluate(() => ({ x: Math.round(innerWidth * 0.6), y: Math.round(innerHeight * 0.6) }));
    await page.mouse.move(x, y);

    // At the end, the page stops growing. Look a few times: the next listings may be slow to load.
    const started = Date.now();
    const deadline = started + MAX_VISIT_MS;
    let steps = 0;
    let last = '';
    let quiet = 0;
    let end: 'end' | 'stopped' | 'stuck' = 'stopped';
    let place = await placeAt(page, x, y);
    for (let i = 1; ; i++) {
      steps = i;
      if (collector.size && until.enough()) break;
      if (Date.now() > deadline) break;
      place = await placeAt(page, x, y);
      const now = `${place.height} ${place.top} ${collector.size}`;
      quiet = now === last ? quiet + 1 : 0;
      last = now;
      const looks = collector.more === false ? LOOKS_AT_END.sure : place.atBottom ? LOOKS_AT_END.unsure : LOOKS_AT_END.stuck;
      if (quiet >= looks) {
        end = collector.more === false || (collector.more === null && place.atBottom && !place.covered) ? 'end' : 'stuck';
        break;
      }
      const step = 500 + Math.random() * 500;
      if (quiet > 1) {
        // Up a little and down again: some pages only load more when they are scrolled.
        await page.mouse.wheel(0, -step);
        await this.pause(0.5, 1, signal);
        await page.mouse.wheel(0, step);
      }
      await page.mouse.wheel(0, step);
      await (quiet ? this.pause(3, 6, signal) : this.pause(1.5, 3.5, signal));
      if (collector.objection || isInterrupted(page.url())) await check();
      if (i % 5 === 0) await until.everySoOften?.();
      // Reads the whole page's text, so not after every step.
      if (i % 15 === 0) await check();
    }
    const more = collector.more === null ? 'unknown' : collector.more ? 'yes' : 'no';
    const kinds = (['active', 'sold', 'draft', 'unknown'] as const).map((k) => `${collector.count(k)} ${k}`).join(', ');
    log(`facebook list${only ? ` ${only.slice(only.lastIndexOf('=') + 1)}` : ''}: ${end} after ${collector.size - before} (in all ${kinds}), ${steps} steps in ${Math.round((Date.now() - started) / 1000)}s, more: ${more}, ${place.height}px${place.inside ? ' inside the page' : ''}${place.covered ? ', covered by a window' : ''}`);
    await check();

    if (!collector.hasList) {
      // Tell "no listings" from "Facebook changed the page": the second must not look like
      // every listing ended.
      const empty = await page.getByText(only ? /We didn.t find anything/ : 'When you start selling, your listings will appear here').first().isVisible();
      if (empty) return 'no listings';
      // Some came without a list around them.
      if (collector.size === before) throw new AdapterError('error', "Couldn't read your listings: Facebook's page looks different than expected.");
    }
    return end;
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

const stalled = (c: ListingCollector) =>
  new AdapterError('transient', `Facebook stopped loading your listings after the first ${c.size}.`);

/** How far down the page is, and any part of it that scrolls by itself, at a point in the window. */
const placeAt = (page: PageContext['page'], x: number, y: number) =>
  page.evaluate(
    ([x, y]) => {
      const root = document.scrollingElement ?? document.documentElement;
      const under = document.elementFromPoint(x!, y!);
      const place = { height: 0, top: 0, atBottom: true, inside: false, covered: !!under?.closest('[role="dialog"]') };
      const add = (e: Element) => {
        place.height += e.scrollHeight;
        place.top += Math.round(e.scrollTop);
        if (e.scrollTop + e.clientHeight < e.scrollHeight - 2) place.atBottom = false;
      };
      // A page that can't scroll is where it has to be.
      const fixed = [root, document.body].some((e) => /hidden|clip/.test(getComputedStyle(e).overflowY));
      if (!fixed) add(root);
      for (let e = under; e && e !== root; e = e.parentElement) {
        if (e.scrollHeight <= e.clientHeight + 2 || !/auto|scroll/.test(getComputedStyle(e).overflowY)) continue;
        place.inside = true;
        add(e);
      }
      return place;
    },
    [x, y],
  );
