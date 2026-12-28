import { type Kysely, sql } from 'kysely';

/** The sale someone told us of before the marketplace showed the listing as sold, so that it isn't counted again. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE listing ADD COLUMN told_sale_id uuid REFERENCES sale_event(id) ON DELETE SET NULL`.execute(db);
  await sql`CREATE INDEX listing_told_sale ON listing (told_sale_id) WHERE told_sale_id IS NOT NULL`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE listing DROP COLUMN told_sale_id`.execute(db);
}
