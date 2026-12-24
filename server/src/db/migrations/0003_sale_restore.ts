import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- The buyer committed but hasn't paid. Still a sale; a later cancellation puts the item back.
    ALTER TABLE sale_event ADD COLUMN awaiting_payment boolean NOT NULL DEFAULT false;
    -- How much the sale took off the item's quantity (never below 0, so an oversold item takes
    -- less than the order's quantity). A cancellation puts back exactly this much.
    ALTER TABLE sale_event ADD COLUMN applied_quantity integer NOT NULL DEFAULT 0;
    ALTER TABLE sale_event ADD COLUMN cancelled_at timestamptz;

    UPDATE sale_event SET applied_quantity = quantity WHERE item_id IS NOT NULL AND NOT cancelled;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE sale_event DROP COLUMN awaiting_payment;
    ALTER TABLE sale_event DROP COLUMN applied_quantity;
    ALTER TABLE sale_event DROP COLUMN cancelled_at;
  `.execute(db);
}
