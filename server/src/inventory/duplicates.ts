import { type SqlBool, sql } from 'kysely';
import { type Database, json } from '../db/index.js';
import type { Item, ItemUpdate, MatchCandidate } from '../db/schema.js';
import type { ItemCard } from '../http/dto.js';
import { normalizeText, titleTokens } from './matcher.js';
import { samePicture } from './photo-check.js';
import type { PhotoStore } from './photos.js';
import { ConflictError, NotFoundError } from './service.js';

export type DuplicateReason = 'photo' | 'title';

export interface DuplicatePair {
  reasons: DuplicateReason[];
  items: [ItemCard, ItemCard];
}

/** With more look-alikes than this, it is a stock photo or a standard title, not one item twice. */
const MAX_ALIKE = 3;
/** "Wool coat" says too little to call two items the same. */
const MIN_TITLE_WORDS = 3;
const MAX_PAIRS = 100;

interface Row {
  id: string;
  title: string;
  size: string | null;
  price_cents: number | null;
  fingerprint: string | null;
}

/** Items that may have been added twice, for a person to decide. */
export class Duplicates {
  constructor(
    private readonly db: Database,
    private readonly photos: PhotoStore,
  ) {}

  /** Items for sale, with what identifies their cover photo. */
  private forSale(): Promise<Row[]> {
    return this.db
      .selectFrom('item')
      .leftJoin(
        (eb) =>
          eb
            .selectFrom('photo')
            .select(['item_id', 'fingerprint'])
            .where('storage_key', 'is not', null)
            .distinctOn('item_id')
            .orderBy('item_id')
            .orderBy('position')
            .as('cover'),
        (join) => join.onRef('cover.item_id', '=', 'item.id'),
      )
      .select(['item.id', 'item.title', 'item.size', 'item.price_cents', 'cover.fingerprint'])
      .where('item.status', 'in', ['active', 'draft'])
      .orderBy('item.created_at', 'desc')
      .orderBy('item.id')
      .execute();
  }

  /** Items for sale whose cover shows the same picture. */
  async withCover(fingerprint: string): Promise<ItemCard[]> {
    const same = (await this.forSale()).filter((i) => i.fingerprint && samePicture(i.fingerprint, fingerprint));
    return same.length > MAX_ALIKE ? [] : this.cards(same.map((i) => i.id));
  }

  async count(): Promise<number> {
    return (await this.find()).length;
  }

  async list(): Promise<{ total: number; pairs: DuplicatePair[] }> {
    const found = await this.find();
    const pairs = found.sort((x, y) => y.reasons.length - x.reasons.length).slice(0, MAX_PAIRS);
    const cards = new Map((await this.cards(pairs.flatMap((p) => [p.a.id, p.b.id]))).map((c) => [c.id, c]));
    return {
      total: found.length,
      pairs: pairs.flatMap(({ a, b, reasons }) => {
        const [x, y] = [cards.get(a.id), cards.get(b.id)];
        return x && y ? [{ reasons, items: [x, y] as [ItemCard, ItemCard] }] : [];
      }),
    };
  }

  private async find(): Promise<{ a: Row; b: Row; reasons: DuplicateReason[] }[]> {
    const [items, distinct] = await Promise.all([this.forSale(), this.db.selectFrom('item_distinct').selectAll().execute()]);
    const apart = new Set(distinct.map((d) => pairKey(d.a, d.b)));
    const found = new Map<string, { a: Row; b: Row; reasons: DuplicateReason[] }>();
    const add = (reason: DuplicateReason, pairs: [Row, Row][]) => {
      const alike = new Map<string, number>();
      for (const i of pairs.flat()) alike.set(i.id, (alike.get(i.id) ?? 0) + 1);
      for (const [a, b] of pairs) {
        const key = pairKey(a.id, b.id);
        if (alike.get(a.id)! > MAX_ALIKE || alike.get(b.id)! > MAX_ALIKE || apart.has(key)) continue;
        const known = found.get(key);
        if (known) known.reasons.push(reason);
        else found.set(key, { a, b, reasons: [reason] });
      }
    };
    add('photo', samePhoto(items));
    add('title', sameTitle(items));
    return [...found.values()];
  }

  /** They are different items: don't ask again. */
  async dismiss(first: string, second: string): Promise<void> {
    if (first === second) throw new ConflictError('Choose two different items');
    const found = await this.db.selectFrom('item').select('id').where('id', 'in', [first, second]).execute();
    if (found.length < 2) throw new NotFoundError('item');
    await this.db.insertInto('item_distinct').values(ordered(first, second)).onConflict((oc) => oc.doNothing()).execute();
  }

  /**
   * They are one item: keep the first, with everything the second has that it lacks. The second's
   * listings move over, so a sale on any of them takes down the others.
   */
  async merge(keepId: string, otherId: string): Promise<void> {
    if (keepId === otherId) throw new ConflictError('Choose two different items');
    const files = await this.db.transaction().execute(async (trx) => {
      // In one order, so two merges can't wait for each other.
      const rows = await trx.selectFrom('item').selectAll().where('id', 'in', [keepId, otherId]).orderBy('id').forUpdate().execute();
      const keep = rows.find((i) => i.id === keepId);
      const other = rows.find((i) => i.id === otherId);
      if (!keep || !other) throw new NotFoundError('item');
      for (const i of [keep, other]) {
        if (i.status !== 'active' && i.status !== 'draft') throw new ConflictError(`"${i.title}" is not for sale any more`);
      }
      const now = new Date();
      for (const table of ['listing', 'job'] as const) {
        await trx.updateTable(table).set({ item_id: keepId, updated_at: now }).where('item_id', '=', otherId).execute();
      }
      for (const table of ['sale_event', 'alert'] as const) {
        await trx.updateTable(table).set({ item_id: keepId }).where('item_id', '=', otherId).execute();
      }
      await this.moveChoices(trx, keepId, otherId);
      await this.moveCandidates(trx, keepId, otherId);
      await sql`
        INSERT INTO item_tag (item_id, tag_id) SELECT ${keepId}, tag_id FROM item_tag WHERE item_id = ${otherId}
        ON CONFLICT DO NOTHING
      `.execute(trx);
      await sql`
        INSERT INTO item_distinct (a, b)
        SELECT least(${keepId}::uuid, o.id), greatest(${keepId}::uuid, o.id)
        FROM (SELECT CASE WHEN a = ${otherId} THEN b ELSE a END AS id FROM item_distinct WHERE ${otherId} IN (a, b)) o
        WHERE o.id <> ${keepId}
        ON CONFLICT DO NOTHING
      `.execute(trx);
      const spare = await this.movePhotos(trx, keepId, otherId);
      // First, because a SKU can only be on one item.
      await trx.deleteFrom('item').where('id', '=', otherId).execute();
      await trx
        .updateTable('item')
        .set({ ...missingFrom(keep, other), updated_at: now })
        .where('id', '=', keepId)
        .execute();
      return spare;
    });
    await Promise.all(files.map((f) => this.photos.remove(f)));
  }

  /** What was chosen or filled in for a marketplace, where nothing was for the item that stays. */
  private async moveChoices(trx: Database, keepId: string, otherId: string): Promise<void> {
    await sql`
      UPDATE item_marketplace k SET details = o.details FROM item_marketplace o
      WHERE k.item_id = ${keepId} AND o.item_id = ${otherId} AND o.account_id = k.account_id
        AND k.details IS NULL AND o.details IS NOT NULL
    `.execute(trx);
    await trx
      .updateTable('item_marketplace')
      .set({ item_id: keepId })
      .where('item_id', '=', otherId)
      .where('account_id', 'not in', trx.selectFrom('item_marketplace').select('account_id').where('item_id', '=', keepId))
      .execute();
  }

  /** Listings in review may name the item that goes. */
  private async moveCandidates(trx: Database, keepId: string, otherId: string): Promise<void> {
    const listings = await trx
      .selectFrom('listing')
      .select(['id', 'match_candidates'])
      .where('link_state', '=', 'review')
      .where(sql<SqlBool>`match_candidates @> ${JSON.stringify([{ itemId: otherId }])}::jsonb`)
      .forUpdate()
      .execute();
    for (const l of listings) {
      const best = new Map<string, MatchCandidate>();
      for (const c of l.match_candidates) {
        const itemId = c.itemId === otherId ? keepId : c.itemId;
        if ((best.get(itemId)?.score ?? -1) < c.score) best.set(itemId, { ...c, itemId });
      }
      await trx.updateTable('listing').set({ match_candidates: json([...best.values()]) }).where('id', '=', l.id).execute();
    }
  }

  /** Add the photos the item doesn't have yet. Returns the files of the others. */
  private async movePhotos(trx: Database, keepId: string, otherId: string): Promise<string[]> {
    const photosOf = (id: string) => trx.selectFrom('photo').selectAll().where('item_id', '=', id).orderBy('position').execute();
    const kept = await photosOf(keepId);
    let position = Math.max(-1, ...kept.map((p) => p.position)) + 1;
    const spare: string[] = [];
    for (const p of await photosOf(otherId)) {
      const known = kept.some(
        (k) =>
          (p.sha256 && k.sha256 === p.sha256) ||
          (p.source_url && k.source_url === p.source_url) ||
          (p.fingerprint && k.fingerprint && samePicture(p.fingerprint, k.fingerprint)),
      );
      if (known) {
        if (p.storage_key) spare.push(p.storage_key);
        continue;
      }
      await trx.updateTable('photo').set({ item_id: keepId, position: position++ }).where('id', '=', p.id).execute();
    }
    return spare;
  }

  /** In the order of the ids. */
  private async cards(ids: string[]): Promise<ItemCard[]> {
    if (!ids.length) return [];
    const [items, covers, listings] = await Promise.all([
      this.db.selectFrom('item').selectAll().where('id', 'in', ids).execute(),
      this.db
        .selectFrom('photo')
        .select(['id', 'item_id'])
        .where('item_id', 'in', ids)
        .where('storage_key', 'is not', null)
        .distinctOn('item_id')
        .orderBy('item_id')
        .orderBy('position')
        .execute(),
      this.db.selectFrom('listing').select(['item_id', 'marketplace']).distinct().where('item_id', 'in', ids).where('status', '=', 'active').execute(),
    ]);
    const cover = new Map(covers.map((c) => [c.item_id, `/api/photos/${c.id}/file`]));
    const byId = new Map(items.map((i) => [i.id, i]));
    return ids.flatMap((id) => {
      const i = byId.get(id);
      if (!i) return [];
      return [
        {
          id,
          title: i.title,
          sku: i.sku,
          size: i.size,
          priceCents: i.price_cents,
          currency: i.currency.trim(),
          status: i.status,
          createdAt: i.created_at.toISOString(),
          coverPhotoUrl: cover.get(id) ?? null,
          listedOn: listings.filter((l) => l.item_id === id).map((l) => l.marketplace),
        },
      ];
    });
  }
}

const ordered = (x: string, y: string) => (x < y ? { a: x, b: y } : { a: y, b: x });
const pairKey = (x: string, y: string) => Object.values(ordered(x, y)).join();

/** The same photo on two sizes is one design, sold in two sizes. */
const otherSize = (x: Row, y: Row) => Boolean(x.size && y.size && normalizeText(x.size) !== normalizeText(y.size));

function pairsWithin(groups: Iterable<Row[]>, same: (x: Row, y: Row) => boolean): [Row, Row][] {
  const pairs = new Map<string, [Row, Row]>();
  for (const group of groups) {
    for (const [n, x] of group.entries()) {
      for (const y of group.slice(n + 1)) if (same(x, y)) pairs.set(pairKey(x.id, y.id), [x, y]);
    }
  }
  return [...pairs.values()];
}

/**
 * Comparing every photo with every other takes long with thousands of items. Fingerprints at most
 * seven bits apart have at least one of eight parts in common, so only compare those.
 */
function samePhoto(items: Row[]): [Row, Row][] {
  const parts = new Map<string, Row[]>();
  for (const i of items) {
    if (!i.fingerprint) continue;
    for (let n = 0; n < 16; n += 2) {
      const part = `${n}:${i.fingerprint.slice(n, n + 2)}`;
      const same = parts.get(part);
      if (same) same.push(i);
      else parts.set(part, [i]);
    }
  }
  return pairsWithin(parts.values(), (x, y) => !otherSize(x, y) && samePicture(x.fingerprint!, y.fingerprint!));
}

function sameTitle(items: Row[]): [Row, Row][] {
  const titles = new Map<string, Row[]>();
  for (const i of items) {
    const words = [...titleTokens(i.title)].sort();
    if (words.length < MIN_TITLE_WORDS) continue;
    const key = JSON.stringify([words, i.price_cents]);
    titles.set(key, [...(titles.get(key) ?? []), i]);
  }
  return pairsWithin(titles.values(), (x, y) => !otherSize(x, y));
}

/** What the item that stays takes over from the other. Its own values win. */
function missingFrom(keep: Item, other: Item): ItemUpdate {
  return {
    sku: keep.sku ?? other.sku,
    description: keep.description || other.description,
    ...(keep.price_cents === null ? { price_cents: other.price_cents, currency: other.currency } : {}),
    cost_cents: keep.cost_cents ?? other.cost_cents,
    condition: keep.condition ?? other.condition,
    brand: keep.brand ?? other.brand,
    size: keep.size ?? other.size,
    category: keep.category ?? other.category,
    notes: [...new Set([keep.notes, other.notes].filter(Boolean))].join('\n\n'),
    quantity: Math.max(keep.quantity, other.quantity),
    status: keep.status === 'active' || other.status === 'active' ? 'active' : 'draft',
  };
}
