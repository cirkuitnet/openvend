import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- Browser marketplaces: when the listing's own page was read (once), and the tries so far.
    ALTER TABLE listing
      ADD COLUMN details_read_at timestamptz,
      ADD COLUMN details_tried_at timestamptz,
      ADD COLUMN details_tries integer NOT NULL DEFAULT 0;
    CREATE INDEX listing_details_tried ON listing (account_id, details_tried_at) WHERE details_tried_at IS NOT NULL;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE listing DROP COLUMN details_read_at, DROP COLUMN details_tried_at, DROP COLUMN details_tries
  `.execute(db);
}
