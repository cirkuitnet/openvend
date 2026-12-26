import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE listing
      -- While it is under review: is a small copy of its cover stored, and what does it show?
      ADD COLUMN cover_stored boolean NOT NULL DEFAULT false,
      ADD COLUMN cover_fingerprint text,
      -- Items a person said it isn't.
      ADD COLUMN rejected_items uuid[] NOT NULL DEFAULT '{}'
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE listing DROP COLUMN cover_stored, DROP COLUMN cover_fingerprint, DROP COLUMN rejected_items
  `.execute(db);
}
