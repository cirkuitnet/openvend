import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE item_marketplace
      -- Switched on together with many others: don't put it up without a description.
      ADD COLUMN needs_description boolean NOT NULL DEFAULT false
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE item_marketplace DROP COLUMN needs_description`.execute(db);
}
