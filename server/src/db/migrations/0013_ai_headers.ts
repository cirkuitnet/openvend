import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- Extra request headers for a custom AI server, sealed. NULL: none.
    ALTER TABLE ai_settings ADD COLUMN headers bytea;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE ai_settings DROP COLUMN headers`.execute(db);
}
