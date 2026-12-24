import {
  AdapterError,
  type CheckSalesPayload,
  type CheckSalesResultInput,
  type ExternalListingInput,
  type ImportListingsPayload,
  type ImportListingsResultInput,
} from '@openvend/contract';
import type { BrowserAdapter, PageContext } from '../adapter.js';
import { ListingCollector } from './listings.js';
import { assertUsable, isInterrupted, sessionUser } from './session.js';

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

  async importListings(ctx: PageContext, _payload: ImportListingsPayload): Promise<ImportListingsResultInput> {
    return this.readListings(ctx);
  }

  /** Facebook has no orders for local sales: a listing that turned "sold" is the sale. */
  async checkSales(ctx: PageContext, payload: CheckSalesPayload): Promise<CheckSalesResultInput> {
    const checkedUntil = new Date().toISOString();
    const { listings } = await this.readListings(ctx);
    const active = new Set(payload.activeExternalIds);
    return {
      statusUpdates: listings
        .filter((l) => active.has(l.externalId) && l.status === 'sold')
        .map((l) => ({ externalId: l.externalId, status: l.status })),
      checkedUntil,
    };
  }

  private async readListings({ context, page }: PageContext): Promise<{ listings: ExternalListingInput[]; complete: boolean }> {
    const collector = new ListingCollector();
    collector.listen(page);

    // The home page first, then Marketplace, like a person would.
    await this.open(page, '/');
    await this.pause(3, 7);
    await assertUsable(context, page, this.origin);
    await this.open(page, '/marketplace/you/selling');
    await this.pause(4, 8);
    await assertUsable(context, page, this.origin);
    await collector.addPage(page);

    // Scroll until the page stops growing. Two quiet rounds, since more may still be loading.
    let height = 0;
    let quiet = 0;
    for (let i = 0; i < 60 && quiet < 2; i++) {
      const now = await page.evaluate(() => document.body.scrollHeight);
      quiet = now === height && (await atBottom(page)) ? quiet + 1 : 0;
      height = now;
      await page.mouse.wheel(0, 500 + Math.random() * 500);
      await this.pause(1.5, 3.5);
    }

    const { listings } = collector;
    if (!listings.length) {
      // Tell "no listings" from "Facebook changed the page": the second must not look like
      // every listing ended.
      const empty = await page.getByText('When you start selling, your listings will appear here').isVisible();
      if (!empty) throw new AdapterError('error', "Couldn't read your listings: Facebook's page looks different than expected.");
      return { listings, complete: true };
    }
    // Never claim to have seen them all. If Facebook changes how later listings load, the ones
    // we miss would be marked as ended, and a live listing OpenVend believes is gone can sell twice.
    return { listings, complete: false };
  }

  private async open(page: PageContext['page'], path: string): Promise<void> {
    try {
      await page.goto(this.origin + path, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    } catch (cause) {
      throw new AdapterError('transient', "Couldn't open Facebook.", { cause });
    }
  }

  private pause(minSeconds: number, maxSeconds: number): Promise<void> {
    const seconds = minSeconds + Math.random() * (maxSeconds - minSeconds);
    return new Promise((r) => setTimeout(r, seconds * 1000 * this.pace));
  }
}

const atBottom = (page: PageContext['page']) =>
  page.evaluate(() => window.scrollY + window.innerHeight >= document.body.scrollHeight - 2);
