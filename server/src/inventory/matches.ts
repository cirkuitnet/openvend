import { sha256Hex } from '../lib/crypto.js';
import { type Database, json } from '../db/index.js';
import { Remembered } from '../db/remembered.js';
import type { ListingStatus, MatchCandidate } from '../db/schema.js';
import { type DuplicateReason, type Duplicates, type FoundPair, MAX_ALIKE } from './duplicates.js';
import { measuresDiffer, sameText } from './matcher.js';
import { PictureIndex } from './photo-check.js';
import type { PhotoStore } from './photos.js';
import { ConflictError, type InventoryService, NotFoundError } from './service.js';

/** What may be the same as an item: an imported listing without an item, or another item. */
export interface MatchFrom {
  kind: 'listing' | 'item';
  id: string;
}

/** Where one side of a match is listed. */
export interface MatchListing {
  marketplace: string;
  status: ListingStatus;
  priceCents: number | null;
  currency: string | null;
  url: string | null;
}

export interface MatchSide extends MatchFrom {
  title: string;
  photoUrl: string | null;
  sku: string | null;
  size: string | null;
  sold: boolean;
  /** The item's own price, or the listing's. */
  priceCents: number | null;
  currency: string | null;
  listings: MatchListing[];
}

export interface Match {
  from: MatchSide;
  /** The items it may be, best first. The one chosen stays. None: nothing looks like it any more. */
  items: MatchSide[];
  /** What speaks for the first one. */
  reasons: DuplicateReason[];
  /** Safe enough to be ticked before anyone looks. */
  suggested: boolean;
}

export interface MatchChoice {
  from: MatchFrom;
  itemId: string;
}

/** An item that may be the same as something else. */
export interface Undecided {
  itemId: string;
  /** The account with the listing it may be. Null: it may be another item, wherever that goes up. */
  accountId: string | null;
}

interface Compared {
  /** Everything to decide, in the order people see it. */
  rows: Row[];
  samePhoto: Undecided[];
  /** Two that only have alike titles, and photos the AI hasn't compared. */
  unsure: Unsure[];
  /** Listings that looked like an item by their title, until the AI compared the photos. */
  settled: string[];
}

export interface UnsureSide extends MatchFrom {
  title: string;
  size: string | null;
}

export interface Unsure {
  /** What the opinion is remembered by. */
  key: string;
  sides: [UnsureSide, UnsureSide];
}

interface Candidate {
  itemId: string;
  reasons: DuplicateReason[];
  suggested: boolean;
}

interface Row {
  from: MatchFrom;
  candidates: Candidate[];
  created: Date;
}

interface ReviewListing {
  id: string;
  account_id: string;
  title: string;
  size: string | null;
  status: ListingStatus;
  match_candidates: MatchCandidate[];
  rejected_items: string[];
  cover_fingerprint: string | null;
  created_at: Date;
}

interface PicturedItem {
  id: string;
  title: string;
  size: string | null;
  /** Of its first photo. */
  cover: string | null;
  /** Are photos of it still on their way? */
  waiting: boolean;
  /** Accounts it is live on. */
  accounts: Set<string>;
}

/**
 * Everything a person has to decide: imported listings that may be an item OpenVend has, and items
 * that may be there twice. Titles were compared when a listing came in. Photos arrive later, on
 * either side, so those are compared when someone looks.
 */
export class Matches {
  /** Comparing thousands of photos takes a moment, and every screen needs the outcome. */
  readonly compared: Remembered<Compared>;

  constructor(
    private readonly db: Database,
    private readonly inventory: InventoryService,
    private readonly duplicates: Duplicates,
    private readonly photos: PhotoStore,
  ) {
    this.compared = new Remembered(db, () => this.compareAll());
  }

  async list(page: { limit: number; offset: number }): Promise<{ total: number; matches: Match[] }> {
    const { rows } = await this.compared.get();
    return { total: rows.length, matches: await this.describe(rows.slice(page.offset, page.offset + page.limit)) };
  }

  /**
   * Items with the same photo as something else, until a person says whether they are one: listing
   * them could put one thing up twice. Exactly those that `list` asks about.
   */
  async samePhoto({ fresh = false }: { fresh?: boolean } = {}): Promise<Undecided[]> {
    if (fresh) this.compared.forget();
    return (await this.compared.get()).samePhoto;
  }

  /** Someone changed something, so the next screen has to show it. */
  forget(): void {
    this.compared.forget();
  }

  /** How many listings, and how many pairs of items, wait for a person. */
  async counts(): Promise<{ listings: number; pairs: number }> {
    const { rows } = await this.compared.get();
    const listings = rows.filter((r) => r.from.kind === 'listing').length;
    return { listings, pairs: rows.length - listings };
  }

  /** What the AI could take a look at. */
  async unsure(): Promise<Unsure[]> {
    return (await this.compared.get()).unsure;
  }

  /** Listings that turned out to be nothing OpenVend has become items, as if they had never looked like one. */
  async settle(): Promise<number> {
    if (!(await this.compared.get()).settled.length) return 0;
    this.compared.forget();
    const { settled } = await this.compared.get();
    let done = 0;
    let failed: unknown;
    for (const id of settled) {
      try {
        await this.inventory.createItemFromListing(id, null);
        await this.photos.removeCovers([id]);
        done++;
      } catch (err) {
        // Otherwise someone was faster. The rest goes on, and this one stays for a person.
        if (!(err instanceof NotFoundError || err instanceof ConflictError)) failed ??= err;
      }
    }
    this.compared.forget();
    if (failed) throw failed;
    return done;
  }

  private async compareAll(): Promise<Compared> {
    const [listings, found, items, opinions] = await Promise.all([
      this.underReview(),
      this.duplicates.find(),
      this.forSale(),
      this.opinions(),
    ]);
    const accounts = new Map(listings.map((l) => [l.id, l.account_id]));
    const all = fromListings(listings, items, opinions);
    // It is gone, and like nothing here: there is nothing to decide.
    const listed = all.filter(({ candidates }, n) => candidates.length || listings[n]!.status !== 'ended');
    const pairs = found.filter(({ a, b, reasons }) => {
      if (reasons.includes('photo')) return true;
      const [x, y] = [items.byId.get(a.id), items.byId.get(b.id)];
      // Ask once there is something to see: most turn out to be different.
      if ((x?.waiting && !x.cover) || (y?.waiting && !y.cover)) return false;
      return !x || !y || !saidDifferent(x, y, opinions);
    });
    const samePhoto = [
      // Not compared yet, so it may be the same.
      ...[...items.unchecked].map((itemId) => ({ itemId, accountId: null })),
      ...pairs.filter((p) => p.reasons.includes('photo')).flatMap(({ a, b }) => [a, b].map(({ id }) => ({ itemId: id, accountId: null }))),
      ...listed.flatMap(({ from, candidates }) =>
        candidates.filter((c) => c.reasons.includes('photo')).map((c) => ({ itemId: c.itemId, accountId: accounts.get(from.id)! })),
      ),
    ];
    const rows = [...listed, ...fromPairs(pairs, items)];
    const rank = ({ candidates: [best] }: Row) => (!best ? 3 : best.suggested ? 0 : best.reasons.includes('photo') ? 1 : 2);
    rows.sort((x, y) => rank(x) - rank(y) || x.created.getTime() - y.created.getTime() || (x.from.id < y.from.id ? -1 : 1));
    const unsure = new Map<string, Unsure>();
    const ask = (from: MatchFrom, x: Shown, itemId: string) => {
      const y = items.byId.get(itemId);
      const key = y && opinionKey(x, y);
      if (key && !opinions.has(key)) {
        unsure.set(key, { key, sides: [{ ...from, title: x.title, size: x.size }, { kind: 'item', id: itemId, title: y.title, size: y.size }] });
      }
    };
    const byId = new Map(listings.map((l) => [l.id, l]));
    for (const { from, candidates } of rows) {
      const x = from.kind === 'listing' ? shown(byId.get(from.id)!) : items.byId.get(from.id);
      if (x) for (const c of candidates) if (!c.reasons.includes('photo')) ask(from, x, c.itemId);
    }
    const settled = listings.flatMap((l, n) =>
      !all[n]!.candidates.length && l.match_candidates.length && LIVE.includes(l.status) ? [l.id] : [],
    );
    return { rows, samePhoto, unsure: [...unsure.values()], settled };
  }

  /** These are the same. Each on its own: one that changed in the meantime doesn't hold up the others. */
  async link(choices: readonly MatchChoice[]): Promise<{ linked: number; skipped: number }> {
    let linked = 0;
    const settled: string[] = [];
    // Listings first: merging takes an item away that one of them may belong to.
    for (const { from, itemId } of choices.toSorted((x, y) => Number(x.from.kind === 'item') - Number(y.from.kind === 'item'))) {
      try {
        if (from.kind === 'listing') {
          await this.inventory.linkListing(from.id, itemId, { onlyFromReview: true });
          settled.push(from.id);
        } else {
          await this.duplicates.merge(itemId, from.id);
        }
        linked++;
      } catch (err) {
        if (!(err instanceof NotFoundError || err instanceof ConflictError)) throw err;
      }
    }
    await this.photos.removeCovers(settled);
    return { linked, skipped: choices.length - linked };
  }

  /**
   * Not the same. A listing moves on to the next item it may be. After the last one, or with no item
   * named, it becomes an item of its own.
   */
  async different({ from, itemId }: { from: MatchFrom; itemId: string | null }): Promise<{ createdItem: { id: string; title: string } | null }> {
    if (from.kind === 'item') {
      if (!itemId) throw new ConflictError('Say which item it is not');
      await this.duplicates.dismiss(from.id, itemId);
      return { createdItem: null };
    }
    const [listing] = await this.underReview(from.id);
    if (!listing) throw new NotFoundError('listing');
    const [row] = fromListings([listing], await this.forSale(), await this.opinions());
    const left = itemId ? row!.candidates.filter((c) => c.itemId !== itemId) : [];
    if (left.length) {
      await this.db
        .updateTable('listing')
        .set({
          match_candidates: json(listing.match_candidates.filter((c) => c.itemId !== itemId)),
          rejected_items: [...new Set([...listing.rejected_items, itemId!])],
          updated_at: new Date(),
        })
        .where('id', '=', from.id)
        .where('link_state', '=', 'review')
        .execute();
      return { createdItem: null };
    }
    const { item } = await this.inventory.createItemFromListing(from.id, row!.candidates.map((c) => c.itemId));
    await this.photos.removeCovers([from.id]);
    return { createdItem: { id: item.id, title: item.title } };
  }

  private underReview(id?: string): Promise<ReviewListing[]> {
    return this.db
      .selectFrom('listing')
      .select(['id', 'account_id', 'title', 'status', 'match_candidates', 'rejected_items', 'cover_fingerprint', 'created_at'])
      .select((eb) => eb.ref('data', '->>').key('size').$castTo<string | null>().as('size'))
      .where('link_state', '=', 'review')
      .$if(!!id, (q) => q.where('id', '=', id!))
      .execute();
  }

  private async opinions(): Promise<Opinions> {
    const rows = await this.db.selectFrom('match_opinion').select(['key', 'different']).execute();
    return new Map(rows.map((o) => [o.key, o.different]));
  }

  private async forSale(): Promise<Items> {
    const [items, photos, live, jobs] = await Promise.all([
      this.db.selectFrom('item').select(['id', 'title', 'size']).where('status', 'in', ['active', 'draft']).execute(),
      this.db.selectFrom('photo').select(['item_id', 'fingerprint', 'issues']).where('storage_key', 'is not', null).orderBy('position').execute(),
      this.db.selectFrom('listing').select(['item_id', 'account_id']).where('item_id', 'is not', null).where('status', 'in', LIVE).execute(),
      this.db.selectFrom('job').select('item_id').distinct().where('type', '=', 'fetch_photo').where('status', 'in', ['queued', 'running']).where('item_id', 'is not', null).execute(),
    ]);
    const waiting = new Set(jobs.map((j) => j.item_id));
    const byId = new Map<string, PicturedItem>(items.map((i) => [i.id, { ...i, cover: null, waiting: waiting.has(i.id), accounts: new Set() }]));
    for (const l of live) byId.get(l.item_id!)?.accounts.add(l.account_id);
    const pictures = new PictureIndex<PicturedItem>();
    const covered = new Set<string>();
    const unchecked = new Set<string>();
    for (const p of photos) {
      const item = byId.get(p.item_id);
      if (!item) continue;
      if (!covered.has(item.id)) item.cover = p.fingerprint;
      covered.add(item.id);
      if (!p.issues) unchecked.add(item.id);
      if (p.fingerprint) pictures.add(p.fingerprint, item);
    }
    return { byId, pictures, unchecked };
  }

  private async describe(rows: Row[]): Promise<Match[]> {
    const listingIds = rows.flatMap((r) => (r.from.kind === 'listing' ? [r.from.id] : []));
    const itemIds = [...new Set(rows.flatMap((r) => [...(r.from.kind === 'item' ? [r.from.id] : []), ...r.candidates.map((c) => c.itemId)]))];
    const sides = new Map([...(await this.listingSides(listingIds)), ...(await this.itemSides(itemIds))].map((s) => [`${s.kind}:${s.id}`, s]));
    return rows.flatMap(({ from, candidates }) => {
      const side = sides.get(`${from.kind}:${from.id}`);
      if (!side) return [];
      // Gone since the listing came in: deleted, not merged.
      const known = candidates.flatMap((c) => {
        const item = sides.get(`item:${c.itemId}`);
        return item ? [{ ...c, item }] : [];
      });
      const [best] = known;
      return [{ from: side, items: known.map((k) => k.item), reasons: best?.reasons ?? [], suggested: best?.suggested ?? false }];
    });
  }

  private async listingSides(ids: string[]): Promise<MatchSide[]> {
    if (!ids.length) return [];
    const listings = await this.db.selectFrom('listing').selectAll().where('id', 'in', ids).execute();
    return listings.map((l) => ({
      kind: 'listing',
      id: l.id,
      title: l.title,
      photoUrl: l.cover_stored ? `/api/listings/${l.id}/cover` : ((l.data.photoUrls as string[] | undefined)?.[0] ?? null),
      sku: l.sku,
      size: (l.data.size as string | undefined) ?? null,
      sold: l.status === 'sold',
      priceCents: l.price_cents,
      currency: l.currency?.trim() ?? null,
      listings: [toMatchListing(l)],
    }));
  }

  private async itemSides(ids: string[]): Promise<MatchSide[]> {
    if (!ids.length) return [];
    const [items, covers, listings] = await Promise.all([
      this.db.selectFrom('item').select(['id', 'title', 'sku', 'size', 'price_cents', 'currency', 'status']).where('id', 'in', ids).execute(),
      this.db
        .selectFrom('photo')
        .select(['id', 'item_id'])
        .where('item_id', 'in', ids)
        .where('storage_key', 'is not', null)
        .distinctOn('item_id')
        .orderBy('item_id')
        .orderBy('position')
        .execute(),
      this.db
        .selectFrom('listing')
        .select(['item_id', 'marketplace', 'status', 'price_cents', 'currency', 'url'])
        .where('item_id', 'in', ids)
        .where('status', 'in', LIVE)
        .orderBy('marketplace')
        .orderBy('created_at')
        .execute(),
    ]);
    const cover = new Map(covers.map((c) => [c.item_id, `/api/photos/${c.id}/file`]));
    return items.map((i) => ({
      kind: 'item',
      id: i.id,
      title: i.title,
      photoUrl: cover.get(i.id) ?? null,
      sku: i.sku,
      size: i.size,
      sold: i.status === 'sold',
      priceCents: i.price_cents,
      currency: i.currency.trim(),
      listings: listings.filter((l) => l.item_id === i.id).map(toMatchListing),
    }));
  }
}

const LIVE: ListingStatus[] = ['active', 'draft', 'unknown'];

interface Items {
  byId: Map<string, PicturedItem>;
  pictures: PictureIndex<PicturedItem>;
  /** Items with a photo that has no fingerprint yet, after an update that changed how those are made. */
  unchecked: Set<string>;
}

const toMatchListing = (l: { marketplace: string; status: ListingStatus; price_cents: number | null; currency: string | null; url: string | null }): MatchListing => ({
  marketplace: l.marketplace,
  status: l.status,
  priceCents: l.price_cents,
  currency: l.currency?.trim() ?? null,
  url: l.url,
});

/** Says the text that these are two versions of a product, photographed once? */
const otherVersion = (x: { title: string; size: string | null }, y: { title: string; size: string | null }) =>
  sameText(x.size, y.size) === false || measuresDiffer(x.title, y.title);

/** What a person sees of one side. */
type Shown = Pick<PicturedItem, 'title' | 'size' | 'cover'>;
/** Is it sure that they are different? By key. */
type Opinions = Map<string, boolean>;

const shown = (l: ReviewListing): Shown => ({ title: l.title, size: l.size, cover: l.cover_fingerprint });

/** Null: without two photos to compare there is nothing to ask. */
function opinionKey(x: Shown, y: Shown): string | null {
  if (!x.cover || !y.cover) return null;
  return sha256Hex(JSON.stringify([x, y].map((s) => JSON.stringify([s.title, s.size, s.cover])).sort()));
}

const saidDifferent = (x: Shown, y: Shown, opinions: Opinions) => opinions.get(opinionKey(x, y) ?? '') ?? false;

const shareAccount = (x: PicturedItem | undefined, y: PicturedItem | undefined) => [...(x?.accounts ?? [])].some((id) => y?.accounts.has(id));

function fromListings(listings: ReviewListing[], items: Items, opinions: Opinions): Row[] {
  const covers = new PictureIndex<ReviewListing>();
  for (const l of listings) if (l.cover_fingerprint) covers.add(l.cover_fingerprint, l);
  const rows = listings.map((l): Row => {
    let samePhoto = l.cover_fingerprint ? [...items.pictures.find(l.cover_fingerprint)] : [];
    // With more look-alikes than this, it is a stock photo.
    if (samePhoto.length > MAX_ALIKE) samePhoto = [];
    samePhoto = samePhoto.filter((i) => sameText(l.size, i.size) !== false && !l.rejected_items.includes(i.id));
    // The same photo twice on one account: two of a kind, and only a person knows which is which.
    const alone = () => [...covers.find(l.cover_fingerprint!)].every((o) => o === l || o.account_id !== l.account_id);
    const only = samePhoto.length === 1 ? samePhoto[0]! : null;
    const suggested =
      only !== null && LIVE.includes(l.status) && !only.accounts.has(l.account_id) && !otherVersion(l, only) && alone();
    const byTitle = l.match_candidates.filter((c) => !l.rejected_items.includes(c.itemId)).toSorted((x, y) => y.score - x.score);
    const titled = new Set(byTitle.map((c) => c.itemId));
    const candidates = new Map<string, Candidate>();
    for (const i of samePhoto.toSorted((x, y) => Number(titled.has(y.id)) - Number(titled.has(x.id)))) {
      candidates.set(i.id, { itemId: i.id, reasons: titled.has(i.id) ? ['photo', 'title'] : ['photo'], suggested });
    }
    for (const { itemId } of byTitle) {
      const item = items.byId.get(itemId);
      if (item && saidDifferent(shown(l), item, opinions)) continue;
      if (!candidates.has(itemId)) candidates.set(itemId, { itemId, reasons: ['title'], suggested: false });
    }
    return { from: { kind: 'listing', id: l.id }, candidates: [...candidates.values()], created: l.created_at };
  });
  // An item with several photos can look like two listings of one account. It is up there once at most.
  const key = (n: number) => `${listings[n]!.account_id} ${rows[n]!.candidates[0]!.itemId}`;
  const claims = new Map<string, number>();
  const ticked = rows.flatMap(({ candidates: [best] }, n) => (best?.suggested ? [n] : []));
  for (const n of ticked) claims.set(key(n), (claims.get(key(n)) ?? 0) + 1);
  for (const n of ticked.filter((n) => claims.get(key(n))! > 1)) rows[n]!.candidates[0]!.suggested = false;
  return rows;
}

function fromPairs(pairs: FoundPair[], items: Items): Row[] {
  const photoPairs = new Map<string, number>();
  for (const { a, b, reasons } of pairs) {
    if (reasons.includes('photo')) for (const { id } of [a, b]) photoPairs.set(id, (photoPairs.get(id) ?? 0) + 1);
  }
  return pairs.map(({ a, b, reasons }) => {
    const [x, y] = [items.byId.get(a.id), items.byId.get(b.id)];
    const suggested =
      reasons.includes('photo') &&
      photoPairs.get(a.id) === 1 &&
      photoPairs.get(b.id) === 1 &&
      !otherVersion(a, b) &&
      // Both up on one account: more likely two things in one photo.
      !shareAccount(x, y);
    // The older one stays: it was there first, and may have been edited.
    return { from: { kind: 'item', id: a.id }, candidates: [{ itemId: b.id, reasons, suggested }], created: a.created_at };
  });
}
