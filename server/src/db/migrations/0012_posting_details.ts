import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- What the marketplace asks beyond the item's own fields: its category, condition, item
    -- specifics, weight. NULL: nobody filled anything in.
    ALTER TABLE item_marketplace ADD COLUMN details jsonb;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE item_marketplace DROP COLUMN details`.execute(db);
}
