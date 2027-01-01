import { type Kysely, sql } from 'kysely';

/** What a marketplace's form offers for a field in a category, like the sizes of dresses. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE field_offer (
      marketplace text NOT NULL,
      category_id text NOT NULL,
      field text NOT NULL,
      -- Empty: the form doesn't ask.
      options jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (marketplace, category_id, field)
    )
  `.execute(db);
  // See db/remembered.ts.
  await sql`
    CREATE TRIGGER inventory_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON field_offer
    FOR EACH STATEMENT EXECUTE FUNCTION inventory_changed()
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE field_offer`.execute(db);
}
