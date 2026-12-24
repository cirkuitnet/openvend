import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- When a listing came down, or may have, because OpenVend did it or asked for it. On
    -- marketplaces without orders that means marking it sold, which must not count as a sale.
    -- Cleared once the listing is seen live again.
    ALTER TABLE listing ADD COLUMN taken_down_at timestamptz;
    UPDATE listing l SET taken_down_at = ended_at
      WHERE status = 'ended' AND EXISTS (
        SELECT 1 FROM job j WHERE j.listing_id = l.id AND j.type = 'delist' AND j.status = 'succeeded'
      );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE listing DROP COLUMN taken_down_at`.execute(db);
}
