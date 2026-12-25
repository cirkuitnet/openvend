import type { ExternalListingInput, ListingStatus, Money } from '@openvend/contract';
import { type Json, PageData, imageOf, isObject } from './page-data.js';

/** Collects the seller's listings, as summed up on "Your listings". */
export class ListingCollector extends PageData {
  private readonly found = new Map<string, ExternalListingInput>();
  /** Listings that changed since they were last taken, and when. */
  private readonly changed = new Map<string, number>();

  constructor(private readonly linkOrigin = 'https://www.facebook.com') {
    super();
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

  protected add(o: Json): void {
    if (typeof o.id !== 'string' || !/^\d+$/.test(o.id)) return;
    if (!('marketplace_listing_title' in o || 'is_sold' in o || 'listing_price' in o)) return;
    const prev = this.found.get(o.id);
    const title = typeof o.marketplace_listing_title === 'string' ? o.marketplace_listing_title : prev?.title;
    // The same listing shows up in pieces; a piece without a title is no use on its own.
    if (!title) return;
    const status = statusOf(o);
    const price = priceOf(o) ?? prev?.price;
    const photo = imageOf(o.primary_listing_photo);
    const next: ExternalListingInput = {
      externalId: o.id,
      url: `${this.linkOrigin}/marketplace/item/${o.id}/`,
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
