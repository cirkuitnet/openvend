import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- Where a person wants an item listed, and at what price. No row: nobody chose, so the
    -- account's settings decide.
    CREATE TABLE item_marketplace (
      item_id     uuid NOT NULL REFERENCES item ON DELETE CASCADE,
      account_id  uuid NOT NULL REFERENCES marketplace_account ON DELETE CASCADE,
      enabled     boolean NOT NULL,
      -- Null: the item's price plus the account's markup.
      price_cents integer CHECK (price_cents >= 0),
      -- Why posting it failed. It isn't tried again until someone clears this.
      post_error  text,
      updated_at  timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (item_id, account_id)
    );
    CREATE INDEX item_marketplace_account ON item_marketplace (account_id);

    -- Whether the last item added by hand was meant for this account.
    ALTER TABLE marketplace_account ADD COLUMN last_choice boolean;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE marketplace_account DROP COLUMN last_choice;
    DROP TABLE item_marketplace;
  `.execute(db);
}
