import { type Kysely, sql } from 'kysely';
import { facebookSize } from '../../marketplaces/facebook/details.js';

/** Listings opened before OpenVend knew Facebook's names for a size kept it only among their attributes. */
export async function up(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ id: string; attributes: Record<string, string> }>`
    SELECT id, data #> '{extra,attributes}' AS attributes FROM listing
    WHERE marketplace = 'facebook' AND NOT data ? 'size' AND jsonb_typeof(data #> '{extra,attributes}') = 'object'
  `.execute(db);
  for (const { id, attributes } of rows) {
    const size = facebookSize(attributes);
    if (!size) continue;
    await sql`UPDATE listing SET data = data || jsonb_build_object('size', ${size}::text) WHERE id = ${id}`.execute(db);
    await sql`
      UPDATE item i SET size = ${size}, updated_at = now()
      FROM listing l
      WHERE l.id = ${id} AND l.item_id = i.id AND l.link_state = 'linked' AND COALESCE(i.size, '') = ''
    `.execute(db);
  }
}

export async function down(): Promise<void> {
  // Nothing to undo: the sizes are right either way.
}
