import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- The model an admin connected for the optional AI features. At most one row; none: AI is off.
    CREATE TABLE ai_settings (
      id           boolean PRIMARY KEY DEFAULT true CHECK (id),
      provider     text NOT NULL CHECK (provider IN ('openai', 'claude', 'custom')),
      -- Only for provider 'custom'.
      base_url     text,
      model        text NOT NULL,
      -- Sealed. A custom server may not need one.
      api_key      bytea,
      -- What the last check found. NULL: not checked.
      reads_photos boolean,
      auto_draft   boolean NOT NULL DEFAULT true,
      smart_search boolean NOT NULL DEFAULT true,
      updated_at   timestamptz NOT NULL DEFAULT now(),
      CHECK ((provider = 'custom') = (base_url IS NOT NULL))
    );

    -- How to number new items. At most one row.
    CREATE TABLE sku_settings (
      id         boolean PRIMARY KEY DEFAULT true CHECK (id),
      prefix     text NOT NULL,
      automatic  boolean NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    -- Item search: whole words in any form (boots finds boot), and similar spellings.
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
    ALTER TABLE item ADD COLUMN search tsvector NOT NULL GENERATED ALWAYS AS (
      setweight(to_tsvector('english', title || ' ' || coalesce(brand, '')), 'A') ||
      setweight(to_tsvector('english', coalesce(category, '') || ' ' || coalesce(size, '') || ' ' || coalesce(condition, '')), 'B') ||
      setweight(to_tsvector('english', left(description, 20000)), 'C') ||
      setweight(to_tsvector('english', notes), 'D')
    ) STORED;
    CREATE INDEX item_search ON item USING gin (search);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE item DROP COLUMN search;
    DROP TABLE sku_settings;
    DROP TABLE ai_settings;
  `.execute(db);
}
