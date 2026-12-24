import type { ExternalListingInput, ListingStatus, Money } from '@openvend/contract';
import type { Page } from 'playwright';

/** Facebook's error code for "Rate limit exceeded", inside a response that says 200. */
const RATE_LIMITED = 1675004;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Collects the seller's listings from the JSON Facebook ships to its own page. The markup is
 * obfuscated and changes often; the data behind it has been steadier. The first listings are
 * in <script type="application/json"> blocks, the rest arrive over /api/graphql on scrolling.
 */
export class ListingCollector {
  private readonly found = new Map<string, ExternalListingInput>();
  /** Listings that changed since they were last taken, and when. */
  private readonly changed = new Map<string, number>();
  /** Set when Facebook refuses to go on. */
  objection: string | null = null;

  listen(page: Page): void {
    page.on('response', (res) => {
      if (!res.url().includes('/api/graphql')) return;
      if (res.status() === 429) this.objection = 'too many requests';
      void res.text().then(
        (t) => this.addGraphql(t),
        () => {},
      );
    });
  }

  async addPage(page: Page): Promise<void> {
    const blocks = await page.$$eval('script[type="application/json"]', (ss) => ss.map((s) => s.textContent ?? ''));
    for (const b of blocks) this.addJson(b);
  }

  /** Several JSON documents, one per line, sometimes behind an anti-hijacking prefix. */
  addGraphql(text: string): void {
    for (const line of text.replace(/^for \(;;\);/, '').split('\n')) this.addJson(line);
  }

  addJson(text: string): void {
    if (!text.trim()) return;
    try {
      this.walk(JSON.parse(text));
    } catch {
      // Not every block is JSON we can read.
    }
  }

  get size(): number {
    return this.found.size;
  }

  has(externalId: string): boolean {
    return this.found.has(externalId);
  }

  get(externalId: string): ExternalListingInput | undefined {
    return this.found.get(externalId);
  }

  /**
   * Listings found or changed since the last call. Leaves out those from the last `settleMs`:
   * a listing arrives in pieces, and the rest may be on its way.
   */
  take(settleMs = 0): ExternalListingInput[] {
    const before = Date.now() - settleMs;
    const ids = [...this.changed].filter(([, at]) => at <= before).map(([id]) => id);
    for (const id of ids) this.changed.delete(id);
    return ids.map((id) => this.found.get(id)!);
  }

  /** `take` again what couldn't be saved. */
  putBack(listings: ExternalListingInput[]): void {
    for (const l of listings) if (!this.changed.has(l.externalId)) this.changed.set(l.externalId, 0);
  }

  get listings(): ExternalListingInput[] {
    return [...this.found.values()];
  }

  private walk(node: unknown): void {
    if (Array.isArray(node)) {
      for (const n of node) this.walk(n);
      return;
    }
    if (!isObject(node)) return;
    if (node.code === RATE_LIMITED || node.error === RATE_LIMITED) this.objection = 'too many requests';
    this.add(node);
    for (const v of Object.values(node)) this.walk(v);
  }

  private add(o: Json): void {
    if (typeof o.id !== 'string' || !/^\d+$/.test(o.id)) return;
    if (!('marketplace_listing_title' in o || 'is_sold' in o || 'listing_price' in o)) return;
    const prev = this.found.get(o.id);
    const title = typeof o.marketplace_listing_title === 'string' ? o.marketplace_listing_title : prev?.title;
    // The same listing shows up in pieces; a piece without a title is no use on its own.
    if (!title) return;
    const status = statusOf(o);
    const price = priceOf(o) ?? prev?.price;
    const photo = photoOf(o);
    const next: ExternalListingInput = {
      externalId: o.id,
      url: `https://www.facebook.com/marketplace/item/${o.id}/`,
      status: status !== 'unknown' ? status : (prev?.status ?? 'unknown'),
      title: title.slice(0, 500),
      ...(price ? { price } : {}),
      photoUrls: photo ? [photo] : (prev?.photoUrls ?? []),
    };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.found.set(o.id, next);
    this.changed.set(o.id, Date.now());
  }
}

function statusOf(o: Json): ListingStatus {
  if (o.is_sold === true) return 'sold';
  if (o.is_draft === true) return 'draft';
  // Pending means a buyer spoke for it: still up, not sold yet.
  if (o.is_pending === true) return 'active';
  // Expired, in review or taken down: not clear which, so don't conclude anything.
  if (o.is_live === false) return 'unknown';
  return 'is_sold' in o || 'is_live' in o ? 'active' : 'unknown';
}

function priceOf(o: Json): Money | undefined {
  const p = isObject(o.listing_price) ? o.listing_price : undefined;
  if (p && typeof p.amount === 'string' && typeof p.currency === 'string' && p.currency.length === 3) {
    const n = Number(p.amount);
    if (Number.isFinite(n) && n >= 0) return { amountCents: Math.round(n * 100), currency: p.currency };
  }
  const formatted = isObject(o.formatted_price) ? o.formatted_price.text : p?.formatted_amount;
  return typeof formatted === 'string' ? parseDollars(formatted) : undefined;
}

export function parseDollars(text: string): Money | undefined {
  if (/^free$/i.test(text.trim())) return { amountCents: 0, currency: 'USD' };
  const m = /^\$([\d,]+(?:\.\d{1,2})?)$/.exec(text.trim());
  return m ? { amountCents: Math.round(Number(m[1]!.replaceAll(',', '')) * 100), currency: 'USD' } : undefined;
}

function photoOf(o: Json): string | undefined {
  const photo = isObject(o.primary_listing_photo) ? o.primary_listing_photo : undefined;
  const image = photo && isObject(photo.image) ? photo.image : undefined;
  return typeof image?.uri === 'string' && URL.canParse(image.uri) ? image.uri : undefined;
}
