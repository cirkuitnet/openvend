import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE listing
      ADD COLUMN renewable_at timestamptz,
      ADD COLUMN renewals_left integer,
      ADD COLUMN renewed_at timestamptz,
      ADD COLUMN renew_requested_at timestamptz,
      ADD COLUMN renew_error text,
      ADD COLUMN renew_retry_at timestamptz
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE listing
      DROP COLUMN renewable_at, DROP COLUMN renewals_left, DROP COLUMN renewed_at,
      DROP COLUMN renew_requested_at, DROP COLUMN renew_error, DROP COLUMN renew_retry_at
  `.execute(db);
}
