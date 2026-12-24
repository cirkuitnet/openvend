import { setTimeout as sleep } from 'node:timers/promises';
import {
  AdapterError,
  type CheckSalesPayload,
  type CheckSalesResultInput,
  type ImportListingsPayload,
  type ImportListingsResultInput,
} from '@openvend/contract';
import type { BrowserAdapter, PageContext } from '../adapter.js';
import { ListingCollector } from './listings.js';
import { assertUsable, isInterrupted, sessionUser } from './session.js';

/** Thousands of listings take a while at reading pace, but a visit has to end some time. */
const MAX_VISIT_MS = 90 * 60_000;
/** A listing arrives in pieces. Wait this long after the last one before saving it. */
const SETTLE_MS = 5000;
/** Listings per save, as many as the server takes at once. */
const MAX_PART = 500;

/**
 * Facebook Marketplace. Read-only: it opens "Your listings", scrolls, and reads. It never
 * signs in (a person does, see sign-in.ts) and never clicks anything.
 */
export class FacebookAdapter implements BrowserAdapter {
  readonly id = 'facebook';
  readonly jobTypes = ['import_listings', 'check_sales'] as const;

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
   * Scroll down "Your listings" until there is enough, or no more. The page can only be read from
   * the top, so going further means passing the listings that were read before.
   */
  private async read(
    { context, page, signal }: PageContext,
    collector: ListingCollector,
    until: { enough(): boolean; everySoOften?(): Promise<void> },
  ): Promise<'end' | 'stopped' | 'no listings'> {
    collector.listen(page);
    const check = async () => {
      signal?.throwIfAborted();
      if (collector.objection) throw new AdapterError('checkpoint', `Facebook asked to slow down (${collector.objection}).`);
      await assertUsable(context, page, this.origin);
    };

    // The home page first, then Marketplace, like a person would.
    await this.open(page, '/');
    await this.pause(3, 7, signal);
    await check();
    await this.open(page, '/marketplace/you/selling');
    await this.pause(4, 8, signal);
    await check();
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

const atBottom = (page: PageContext['page']) =>
  page.evaluate(() => window.scrollY + window.innerHeight >= document.body.scrollHeight - 2);
