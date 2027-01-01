import { type Kysely, sql } from 'kysely';

/**
 * What the AI answered of a marketplace's questions, apart from what people chose: a row in item_marketplace
 * means that someone did.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE item_answers (
      item_id uuid NOT NULL REFERENCES item(id) ON DELETE CASCADE,
      marketplace text NOT NULL,
      details jsonb NOT NULL,
      -- Required questions it left open, for a marketplace whose form takes a request.
      open jsonb NOT NULL DEFAULT '[]',
      -- Of what the questions were about. Null: ask again.
      asked_about text,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (item_id, marketplace)
    )
  `.execute(db);
  // See db/remembered.ts.
  await sql`
    CREATE TRIGGER inventory_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON item_answers
    FOR EACH STATEMENT EXECUTE FUNCTION inventory_changed()
  `.execute(db);
  await sql`
    ALTER TABLE ai_settings
      ADD COLUMN auto_fill boolean NOT NULL DEFAULT true,
      -- Someone agreed to have a paid model go through the whole inventory.
      ADD COLUMN fill_agreed boolean NOT NULL DEFAULT false
  `.execute(db);

  // Until now they were among a person's answers, with a mark.
  await sql`
    INSERT INTO item_answers (item_id, marketplace, details)
    SELECT DISTINCT ON (m.item_id, a.marketplace) m.item_id, a.marketplace, jsonb_strip_nulls(jsonb_build_object(
      'aiFilled', true,
      'categoryId', m.details->'categoryId',
      'categoryName', m.details->'categoryName',
      'weightOz', CASE WHEN m.details->'suggested' ? 'weight' THEN m.details->'weightOz' END,
      'suggested', COALESCE(m.details->'suggested', '[]'),
      'check', COALESCE(m.details->'check', '[]'),
      'aspects', (SELECT COALESCE(jsonb_object_agg(key, value), '{}') FROM jsonb_each(COALESCE(m.details->'aspects', '{}')) WHERE m.details->'suggested' ? key)
    ))
    FROM item_marketplace m JOIN marketplace_account a ON a.id = m.account_id
    WHERE m.details ? 'suggested' OR m.details ? 'aiFilled'
    ORDER BY m.item_id, a.marketplace, m.updated_at DESC
  `.execute(db);
  await sql`
    UPDATE item_marketplace m SET details = (m.details - 'suggested' - 'check' - 'aiFilled')
      - CASE WHEN m.details->'suggested' ? 'category' THEN ARRAY['categoryId', 'categoryName'] ELSE '{}'::text[] END
      - CASE WHEN m.details->'suggested' ? 'weight' THEN ARRAY['weightOz'] ELSE '{}'::text[] END
      || CASE WHEN m.details ? 'aspects' THEN jsonb_build_object('aspects',
        (SELECT COALESCE(jsonb_object_agg(key, value), '{}') FROM jsonb_each(m.details->'aspects') WHERE NOT COALESCE(m.details->'suggested' ? key, false)))
        ELSE '{}' END
    WHERE m.details ? 'suggested' OR m.details ? 'aiFilled'
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE ai_settings DROP COLUMN auto_fill, DROP COLUMN fill_agreed`.execute(db);
  await sql`DROP TABLE item_answers`.execute(db);
}
