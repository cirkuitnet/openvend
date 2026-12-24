import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- The worker whose browser profile holds this account's login. Only it can do the
    -- account's jobs. NULL: any worker (extensions use the person's own browser).
    ALTER TABLE marketplace_account ADD COLUMN worker_id uuid REFERENCES worker ON DELETE SET NULL;

    -- Browser accounts used to start as "connected" before anyone had signed in.
    UPDATE marketplace_account SET status = 'needs_auth', updated_at = now()
    WHERE marketplace = 'facebook' AND status = 'connected'
      AND sales_checked_until IS NULL AND last_import_at IS NULL;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE marketplace_account DROP COLUMN worker_id`.execute(db);
}
