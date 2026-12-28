import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE sale_event
      -- When someone said that the buyer has it, or that it is on its way.
      ADD COLUMN handed_over_at timestamptz
  `.execute(db);
  // Nobody was asked until now. What sold in the last week may still be waiting.
  await sql`
    UPDATE sale_event SET handed_over_at = now()
    WHERE sold_at < now() - interval '7 days' OR (source = 'manual' AND listing_id IS NULL)
  `.execute(db);
  await sql`CREATE INDEX sale_event_to_hand_over ON sale_event (sold_at DESC) WHERE handed_over_at IS NULL AND NOT cancelled`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX sale_event_to_hand_over`.execute(db);
  await sql`ALTER TABLE sale_event DROP COLUMN handed_over_at`.execute(db);
}
