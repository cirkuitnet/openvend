import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- A household's own labels for its items. Never sent to a marketplace.
    CREATE TABLE tag (
      id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name       text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX tag_name ON tag (lower(name));

    CREATE TABLE item_tag (
      item_id uuid NOT NULL REFERENCES item (id) ON DELETE CASCADE,
      tag_id  uuid NOT NULL REFERENCES tag (id) ON DELETE CASCADE,
      PRIMARY KEY (item_id, tag_id)
    );
    CREATE INDEX item_tag_tag ON item_tag (tag_id);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE item_tag;
    DROP TABLE tag;
  `.execute(db);
}
