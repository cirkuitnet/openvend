import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE listing
      -- Its place in the marketplace's own list when that was last read, the newest first.
      ADD COLUMN list_position integer
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE listing DROP COLUMN list_position`.execute(db);
}
