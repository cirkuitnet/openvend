import { type SqlBool, sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { ItemStatusDto, TagName } from '../http/dto.js';
import type { RenewService } from './renew.js';

export const ItemMissing = z.enum(['photos', 'price', 'description', 'sku', 'better_photos']).meta({ id: 'ItemMissing' });
export const ItemSort = z.enum(['newest', 'oldest', 'price_low', 'price_high']).meta({ id: 'ItemSort' });
export type ItemSort = z.infer<typeof ItemSort>;

/** Which items to list. */
export const ItemFilter = z.object({
  q: z
    .string()
    .max(200)
    .optional()
    .describe('Every word has to match, in any form: "boots" finds "boot". Alternatives: "dress|gown".'),
  minPriceCents: z.coerce.number().int().nonnegative().optional(),
  maxPriceCents: z.coerce.number().int().nonnegative().optional(),
  marketplace: z.string().max(50).optional().describe('Only items live there, or sold there. "none": not live anywhere.'),
  minDays: z.coerce.number().int().nonnegative().optional().describe('For sale at least this many days.'),
  maxDays: z.coerce.number().int().nonnegative().optional().describe('For sale at most this many days.'),
  missing: ItemMissing.optional(),
});
export type ItemFilter = z.infer<typeof ItemFilter>;

/** Everything that narrows the list of items on screen. */
export const ItemQuery = ItemFilter.extend({
  status: ItemStatusDto.optional(),
  tag: TagName.optional(),
  pending: z.stringbool().optional().describe('Only items with a listing that is marked pending.'),
  renewable: z.stringbool().optional().describe('Only items with a listing that can be renewed now and neither waits for that nor renews by itself.'),
});
export type ItemQuery = z.infer<typeof ItemQuery>;

const MAX_WORDS = 12;
/** How alike two spellings have to be, from 0 to 1: "pendelton" finds "Pendleton". */
const ALIKE = 0.4;

/** Listed first on a marketplace, or else added here: imports bring in items that are years old. */
const FOR_SALE_SINCE = sql<Date>`coalesce((SELECT min(l.listed_at) FROM listing l WHERE l.item_id = item.id), item.created_at)`;

const words = (q: string | undefined) =>
  (q ?? '')
    .split(/[\s,]+/)
    .map((w) => w.split('|').filter(Boolean))
    .filter((w) => w.length)
    .slice(0, MAX_WORDS);

/** `boot` as a search term that also finds words starting with it. */
const term = (word: string) => sql`to_tsquery('english', ${`'${word.replace(/['\\]/g, ' ')}':*`})`;

function wordMatches(word: string, alike: boolean) {
  const like = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return sql<SqlBool>`(
    item.search @@ ${term(word)} OR item.title ILIKE ${like} OR item.brand ILIKE ${like} OR item.sku ILIKE ${like}
    ${/^sizes?$/i.test(word) ? sql`OR item.size IS NOT NULL` : sql``}
    OR EXISTS (SELECT 1 FROM item_tag it JOIN tag ON tag.id = it.tag_id WHERE it.item_id = item.id AND tag.name ILIKE ${like})
    ${alike && word.length > 3 ? sql`OR word_similarity(${word}, item.title || ' ' || coalesce(item.brand, '')) >= ${ALIKE}` : sql``}
  )`;
}

/** The items that match, not yet ordered or cut into pages. */
export function findItems(db: Database, f: ItemFilter, alike = false) {
  let q = db.selectFrom('item');
  const wanted = words(f.q);
  for (const word of wanted) {
    const ways = word.map((w) => wordMatches(w, alike));
    // "the" and "for" have no search term. Don't insist on them, unless they are all there is.
    if (wanted.length > 1) ways.push(...word.filter((w) => /^[a-z]+$/i.test(w)).map((w) => sql<SqlBool>`numnode(${term(w)}) = 0`));
    q = q.where(sql<SqlBool>`(${sql.join(ways, sql` OR `)})`);
  }
  if (f.minPriceCents !== undefined) q = q.where('item.price_cents', '>=', f.minPriceCents);
  if (f.maxPriceCents !== undefined) q = q.where('item.price_cents', '<=', f.maxPriceCents);
  if (f.marketplace) {
    const live = sql`SELECT 1 FROM listing l WHERE l.item_id = item.id AND l.status = 'active'`;
    q = q.where(
      f.marketplace === 'none'
        ? sql<SqlBool>`NOT EXISTS (${live})`
        : sql<SqlBool>`(EXISTS (${live} AND l.marketplace = ${f.marketplace}) OR (item.status = 'sold' AND EXISTS (
            SELECT 1 FROM sale_event s WHERE s.item_id = item.id AND s.marketplace = ${f.marketplace} AND NOT s.cancelled
          )))`,
    );
  }
  if (f.minDays !== undefined) q = q.where(sql<SqlBool>`${FOR_SALE_SINCE} <= now() - make_interval(days => ${f.minDays}::int)`);
  if (f.maxDays !== undefined) q = q.where(sql<SqlBool>`${FOR_SALE_SINCE} >= now() - make_interval(days => ${f.maxDays}::int)`);
  switch (f.missing) {
    case 'photos':
      q = q.where(sql<SqlBool>`NOT EXISTS (SELECT 1 FROM photo p WHERE p.item_id = item.id)`);
      break;
    case 'better_photos':
      q = q.where(sql<SqlBool>`EXISTS (SELECT 1 FROM photo p WHERE p.item_id = item.id AND p.issues <> '{}')`);
      break;
    case 'price':
      q = q.where('item.price_cents', 'is', null);
      break;
    case 'description':
      q = q.where('item.description', '=', '');
      break;
    case 'sku':
      q = q.where('item.sku', 'is', null);
      break;
  }
  return q;
}

/** What someone sees for a search: the items that match, or when nothing does, those spelled alike. */
export async function matching({ db, renew }: { db: Database; renew: RenewService }, query: ItemQuery, among?: readonly string[]) {
  const { status, tag, pending, renewable, ...filter } = query;
  const ready = renewable ? await renew.readyItems() : null;
  const find = async (alike: boolean) => {
    let items = findItems(db, filter, alike);
    if (status) items = items.where('item.status', '=', status);
    if (pending) {
      items = items.where(sql<SqlBool>`EXISTS (SELECT 1 FROM listing l WHERE l.item_id = item.id AND l.status = 'active' AND l.pending)`);
    }
    if (ready) items = items.where(sql<SqlBool>`item.id = ANY(${ready}::uuid[])`);
    if (tag) {
      const tagged = db.selectFrom('item_tag').innerJoin('tag', 'tag.id', 'item_tag.tag_id').select('item_tag.item_id');
      items = items.where('item.id', 'in', tagged.where(sql`lower(tag.name)`, '=', sql`lower(${tag})`));
    }
    if (among) items = items.where(sql<SqlBool>`item.id = ANY(${among}::uuid[])`);
    const { n } = await items.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow();
    return { items, total: Number(n) };
  };
  const exact = await find(false);
  if (exact.total || !filter.q) return { ...exact, similar: false };
  const alike = await find(true);
  return { ...alike, similar: alike.total > 0 };
}

/** SQL to order by. Without a choice, a search puts the best match first, and a list the newest. */
export function itemOrder(sort: ItemSort | undefined, q: string | undefined) {
  const terms = words(q).flat();
  const newest = sql`item.created_at DESC, item.id`;
  switch (sort) {
    case 'oldest':
      return sql`${FOR_SALE_SINCE} ASC, item.id`;
    case 'newest':
      return sql`${FOR_SALE_SINCE} DESC, item.id`;
    case 'price_low':
      return sql`item.price_cents ASC NULLS LAST, ${newest}`;
    case 'price_high':
      return sql`item.price_cents DESC NULLS LAST, ${newest}`;
    case undefined:
      if (!terms.length) return newest;
      return sql`${sql.join(terms.map((t) => sql`ts_rank(item.search, ${term(t)})`), sql` + `)} DESC, ${newest}`;
  }
}
