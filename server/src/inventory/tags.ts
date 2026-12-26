import { sql } from 'kysely';
import type { Database } from '../db/index.js';

/** The ids of these tags, whatever their case. */
async function tagIds(trx: Database, names: readonly string[], create: boolean): Promise<string[]> {
  // Sorted, so two saves that create the same tags can't wait for each other.
  const wanted = [...new Set(names)].sort();
  if (create) {
    await trx
      .insertInto('tag')
      .values(wanted.map((name) => ({ name })))
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
  const tags = await trx
    .selectFrom('tag')
    .select('id')
    .where(sql<string>`lower(name)`, 'in', wanted.map((name) => sql<string>`lower(${name})`))
    .execute();
  return tags.map((t) => t.id);
}

/**
 * Give an item exactly these tags. Tags that don't exist yet are created; case doesn't make a
 * tag different, and the first spelling stays.
 */
export async function setItemTags(trx: Database, itemId: string, names: readonly string[]): Promise<void> {
  if (!names.length) {
    await trx.deleteFrom('item_tag').where('item_id', '=', itemId).execute();
    return;
  }
  const ids = await tagIds(trx, names, true);
  await trx.deleteFrom('item_tag').where('item_id', '=', itemId).where('tag_id', 'not in', ids).execute();
  await trx
    .insertInto('item_tag')
    .values(ids.map((tag_id) => ({ item_id: itemId, tag_id })))
    .onConflict((oc) => oc.doNothing())
    .execute();
}

/** Give many items these tags, on top of what they have. */
export async function addTags(trx: Database, itemIds: readonly string[], names: readonly string[]): Promise<void> {
  if (!names.length) return;
  const ids = await tagIds(trx, names, true);
  await sql`
    INSERT INTO item_tag (item_id, tag_id) SELECT i, t FROM unnest(${itemIds}::uuid[]) i, unnest(${ids}::uuid[]) t
    ON CONFLICT DO NOTHING
  `.execute(trx);
}

export async function removeTags(trx: Database, itemIds: readonly string[], names: readonly string[]): Promise<void> {
  if (!names.length) return;
  const ids = await tagIds(trx, names, false);
  await sql`DELETE FROM item_tag WHERE item_id = ANY(${itemIds}::uuid[]) AND tag_id = ANY(${ids}::uuid[])`.execute(trx);
}

/** Tag names by item id, in alphabetical order. */
export async function tagsOf(db: Database, itemIds: readonly string[]): Promise<Map<string, string[]>> {
  const tags = new Map(itemIds.map((id): [string, string[]] => [id, []]));
  if (!itemIds.length) return tags;
  const rows = await db
    .selectFrom('item_tag')
    .innerJoin('tag', 'tag.id', 'item_tag.tag_id')
    .select(['item_tag.item_id', 'tag.name'])
    .where('item_tag.item_id', 'in', itemIds)
    .orderBy(sql`lower(tag.name)`)
    .execute();
  for (const row of rows) tags.get(row.item_id)!.push(row.name);
  return tags;
}
