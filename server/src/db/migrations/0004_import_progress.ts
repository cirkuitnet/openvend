import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- A first import through a browser takes days: a batch a day until the end of the list.
    ALTER TABLE marketplace_account ADD COLUMN import_started_at timestamptz;
    ALTER TABLE marketplace_account ADD COLUMN import_finished_at timestamptz;
    ALTER TABLE marketplace_account ADD COLUMN import_scanned integer NOT NULL DEFAULT 0;
    ALTER TABLE marketplace_account ADD COLUMN listing_estimate integer;

    -- For spacing out photo downloads and counting the ones that wait.
    CREATE INDEX job_photo_recent ON job (marketplace, updated_at DESC) WHERE type = 'fetch_photo';
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX job_photo_recent;
    ALTER TABLE marketplace_account DROP COLUMN import_started_at;
    ALTER TABLE marketplace_account DROP COLUMN import_finished_at;
    ALTER TABLE marketplace_account DROP COLUMN import_scanned;
    ALTER TABLE marketplace_account DROP COLUMN listing_estimate;
  `.execute(db);
}
