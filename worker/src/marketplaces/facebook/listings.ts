import type { ExternalListingInput, ListingRenewal, ListingStatus, Money } from '@openvend/contract';
import { type Json, PageData, imageOf, isObject, picturesIn } from './page-data.js';

/** Collects the seller's listings, as summed up on "Your listings". */
export class ListingCollector extends PageData {
  private readonly found = new Map<string, ExternalListingInput>();
  /** What the pieces of each listing said about its state. One that leaves something out doesn't take it back. */
  private readonly states = new Map<string, Json>();
  /** Listings that changed since they were last taken, and when. */
  private readonly changed = new Map<string, number>();
  /** Lists that listings came in, by field name: how many entries so far, and whether there are more. */
  private readonly lists = new Map<string, { entries: number; more: boolean | null }>();

  /** How many listings came with which pictures. The list may have larger covers than the one we take. */
  readonly pictures = new Map<string, number>();

  /** Facebook's own filter on the list being read says whether they are pending. */
  private pendingList: boolean | undefined;

  constructor(private readonly linkOrigin = 'https://www.facebook.com') {
    super();
  }

  get size(): number {
    return this.found.size;
  }

  /** Whether Facebook says there are more to load. Null if it doesn't say. The longest list counts: others may show a few of them. */
  get more(): boolean | null {
    return [...this.lists.values()].sort((a, b) => b.entries - a.entries)[0]?.more ?? null;
  }

  /** A list follows, on a page of its own: of pending listings, of others, or of both. */
  startList(pending?: boolean): void {
    this.lists.clear();
    this.pendingList = pending;
  }

  /** Whether the page had a list with listings in it. */
  get hasList(): boolean {
    return this.lists.size > 0;
  }

  count(status: ListingStatus): number {
    return [...this.found.values()].filter((l) => l.status === status).length;
  }

  has(externalId: string): boolean {
    return this.found.has(externalId);
  }

  get(externalId: string): ExternalListingInput | undefined {
    return this.found.get(externalId);
  }

  /**
   * Listings found or changed since the last call. Leaves out those from the last `settleMs`:
   * a listing arrives in pieces, and the rest may be on its way. Also leaves out those that
   * didn't say whether they are sold, so that a sold one never passes for one that is up.
   */
  take(settleMs = 0): ExternalListingInput[] {
    const before = Date.now() - settleMs;
    const ids = [...this.changed].filter(([id, at]) => at <= before && this.saysIfSold(id)).map(([id]) => id);
    for (const id of ids) this.changed.delete(id);
    if (!ids.length) return [];
    const places = new Map([...this.found.keys()].map((id, i) => [id, i + 1]));
    return ids.map((id) => ({ ...this.found.get(id)!, position: places.get(id)! }));
  }

  /** Whether a listing said if it is sold, or is a draft. */
  private saysIfSold(id: string): boolean {
    const { is_sold: sold, is_draft: draft } = this.states.get(id) ?? {};
    return typeof sold === 'boolean' || draft === true;
  }

  /** There are listings, but none says whether it is sold: Facebook changed its data. */
  get unclear(): boolean {
    return this.found.size > 0 && ![...this.found.keys()].some((id) => this.saysIfSold(id));
  }

  /** `take` again what couldn't be saved. */
  putBack(listings: ExternalListingInput[]): void {
    for (const l of listings) if (!this.changed.has(l.externalId)) this.changed.set(l.externalId, 0);
  }

  get listings(): ExternalListingInput[] {
    return [...this.found.values()];
  }

  protected add(o: Json, field: string): void {
    this.addList(o, field);
    if (typeof o.id !== 'string' || !/^\d+$/.test(o.id)) return;
    if (!isListing(o)) return;
    for (const p of picturesIn(o)) this.pictures.set(p, (this.pictures.get(p) ?? 0) + 1);
    const prev = this.found.get(o.id);
    const state = this.states.get(o.id) ?? {};
    for (const key of STATE) if (typeof o[key] === 'boolean') state[key] = o[key];
    this.states.set(o.id, state);
    const title = typeof o.marketplace_listing_title === 'string' ? o.marketplace_listing_title : prev?.title;
    // The same listing shows up in pieces; a piece without a title is no use on its own.
    if (!title) return;
    const price = priceOf(o) ?? prev?.price;
    const photo = imageOf(o.primary_listing_photo);
    const renewal = renewalOf(o) ?? prev?.renewal;
    const status = statusOf(state);
    const pending = typeof state.is_pending === 'boolean' ? state.is_pending : (prev?.pending ?? this.pendingList);
    const next: ExternalListingInput = {
      externalId: o.id,
      url: `${this.linkOrigin}/marketplace/item/${o.id}/`,
      status,
      ...(status === 'active' && pending !== undefined ? { pending } : {}),
      title: title.slice(0, 500),
      ...(price ? { price } : {}),
      photoUrls: photo ? [photo] : (prev?.photoUrls ?? []),
      ...(renewal ? { renewal } : {}),
    };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.found.set(o.id, next);
    this.changed.set(o.id, Date.now());
  }

  private addList(o: Json, field: string): void {
    // Next to the list there may be one of what isn't up any more, with pages of its own.
    if (/inactive/.test(Array.isArray(o.path) ? o.path.join('.') : field)) return;
    // Sent on its own after the entries: `path` leads to the list.
    if (Array.isArray(o.path) && isObject(o.data)) {
      const more = nextPage(o.data);
      const list = this.lists.get(String(o.path.findLast((p) => typeof p === 'string')));
      if (list && more !== null) list.more = more;
      return;
    }
    const entries = [o.edges, o.nodes].find(Array.isArray);
    if (!entries) return;
    const list = this.lists.get(field);
    const more = nextPage(o);
    // The last page may be empty.
    if (!list && !holdsListing(entries)) return;
    this.lists.set(field, { entries: (list?.entries ?? 0) + entries.length, more: more ?? list?.more ?? null });
  }
}

function nextPage(o: Json): boolean | null {
  return isObject(o.page_info) && typeof o.page_info.has_next_page === 'boolean' ? o.page_info.has_next_page : null;
}

const isListing = (o: Json) => 'marketplace_listing_title' in o || 'is_sold' in o || 'listing_price' in o;

const holdsListing = (v: unknown): boolean =>
  Array.isArray(v) ? v.some(holdsListing) : isObject(v) && (isListing(v) || Object.values(v).some(holdsListing));

const STATE = ['is_sold', 'is_draft', 'is_pending', 'is_live'] as const;

function statusOf(o: Json): ListingStatus {
  if (o.is_sold === true) return 'sold';
  if (o.is_draft === true) return 'draft';
  // Promised to someone: still up, not sold yet.
  if (o.is_pending === true) return 'active';
  // Expired, in review or taken down: not clear which, so don't conclude anything.
  if (o.is_live === false) return 'unknown';
  return 'is_sold' in o || 'is_live' in o ? 'active' : 'unknown';
}

/** `max_bump_count` is 0 where Facebook sets no limit. */
export function renewalOf(o: Json): ListingRenewal | undefined {
  const info = o.marketplace_bump_info;
  if (!isObject(info) || typeof info.days_until_next_bump !== 'number') return undefined;
  const inDays = Math.max(0, Math.ceil(info.days_until_next_bump));
  const { max_bump_count: max, bump_count: done } = info;
  if (typeof max !== 'number' || typeof done !== 'number' || max <= 0) return { inDays };
  return { inDays, left: Math.max(0, max - done) };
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
