import { type Kysely, sql } from 'kysely';

/** A finer fingerprint for photos, and what the AI said about two things that may be the same. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE match_opinion (
      -- Of the titles, sizes and photos it saw, so that a change asks again.
      key text PRIMARY KEY,
      different boolean NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  // See db/remembered.ts.
  await sql`
    CREATE TRIGGER inventory_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON match_opinion
    FOR EACH STATEMENT EXECUTE FUNCTION inventory_changed()
  `.execute(db);
  await forgetFingerprints(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE match_opinion`.execute(db);
  await forgetFingerprints(db);
}

/** The two kinds can't be compared. Photos without issues are checked again when the server starts. */
async function forgetFingerprints(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE photo SET fingerprint = NULL, issues = NULL WHERE storage_key IS NOT NULL`.execute(db);
  await sql`UPDATE listing SET cover_fingerprint = NULL WHERE cover_fingerprint IS NOT NULL`.execute(db);
}
