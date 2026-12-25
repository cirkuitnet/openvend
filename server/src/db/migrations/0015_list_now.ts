import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- Someone pressed "List now" and it couldn't go up at once. Null again once its job is queued.
    ALTER TABLE item_marketplace ADD COLUMN asked_at timestamptz;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE item_marketplace DROP COLUMN asked_at;`.execute(db);
}
