import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- What a person wrote for one marketplace. NULL: the item's own.
    ALTER TABLE item_marketplace ADD COLUMN title text, ADD COLUMN description text;

    -- What is wrong with the picture: 'dark', 'blurry'. NULL: not checked.
    ALTER TABLE photo ADD COLUMN issues text[];
    -- 64 bits in hex that stay nearly the same when the picture is resized or saved again.
    -- NULL: not checked, or too plain to tell apart.
    ALTER TABLE photo ADD COLUMN fingerprint text;

    -- Pairs that look alike, but a person said they are different items.
    CREATE TABLE item_distinct (
      a uuid NOT NULL REFERENCES item ON DELETE CASCADE,
      b uuid NOT NULL REFERENCES item ON DELETE CASCADE,
      PRIMARY KEY (a, b),
      CHECK (a < b)
    );
    CREATE INDEX item_distinct_b ON item_distinct (b);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE item_distinct;
    ALTER TABLE photo DROP COLUMN fingerprint, DROP COLUMN issues;
    ALTER TABLE item_marketplace DROP COLUMN description, DROP COLUMN title;
  `.execute(db);
}
