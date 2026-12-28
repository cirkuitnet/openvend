import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE marketplace_account
      -- How many listings the last import read, when it isn't sure that those are all.
      ADD COLUMN import_unconfirmed integer
  `.execute(db);
  // Until now a page that stopped loading passed for the end of the list, so no first import is sure to have read it all.
  // The number makes it possible to read again right away.
  await sql`
    UPDATE marketplace_account SET import_finished_at = NULL, import_unconfirmed = nullif(import_scanned, 0)
    WHERE marketplace = 'facebook' AND import_finished_at IS NOT NULL
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE marketplace_account DROP COLUMN import_unconfirmed`.execute(db);
}
