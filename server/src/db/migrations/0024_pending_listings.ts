import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE listing
      -- The seller marked it as promised to someone on the marketplace. Still up there, and not sold.
      ADD COLUMN pending boolean NOT NULL DEFAULT false
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE listing DROP COLUMN pending`.execute(db);
}
