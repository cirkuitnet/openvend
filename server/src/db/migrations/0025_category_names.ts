import { type Kysely, sql } from 'kysely';
import { FACEBOOK_CATEGORY_NAMES } from '../../marketplaces/facebook/categories.js';

/** Listings opened before the names were known kept only their category's number. */
export async function up(db: Kysely<unknown>): Promise<void> {
  const names = JSON.stringify(FACEBOOK_CATEGORY_NAMES);
  await sql`
    UPDATE listing SET data = data || jsonb_build_object('category', ${names}::jsonb ->> (data #>> '{extra,categoryId}'))
    WHERE marketplace = 'facebook' AND NOT data ? 'category' AND ${names}::jsonb ? (data #>> '{extra,categoryId}')
  `.execute(db);
  await sql`
    UPDATE item i SET category = l.data ->> 'category', updated_at = now()
    FROM listing l
    WHERE l.item_id = i.id AND l.link_state = 'linked' AND l.marketplace = 'facebook'
      AND l.data #>> '{extra,categoryId}' IS NOT NULL AND l.data ->> 'category' IS NOT NULL AND COALESCE(i.category, '') = ''
  `.execute(db);
}

export async function down(): Promise<void> {
  // Nothing to undo: the names are right either way.
}
