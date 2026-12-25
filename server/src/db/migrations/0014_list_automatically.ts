import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- One "list automatically" switch (settings.autoList) instead of a rule for new items and what
    -- was chosen for the last one. Where neither rule was picked, the account follows the default.
    UPDATE marketplace_account SET settings = (settings - 'newItems') || CASE
      WHEN settings->>'newItems' = 'never' THEN '{"autoList": false, "listFromOthers": false}'::jsonb
      WHEN settings->>'newItems' = 'always' OR settings->>'listFromOthers' = 'true' THEN '{"autoList": true}'::jsonb
      ELSE '{}'::jsonb
    END;
    ALTER TABLE marketplace_account DROP COLUMN last_choice;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE marketplace_account ADD COLUMN last_choice boolean;
    UPDATE marketplace_account SET settings = (settings - 'autoList')
      || CASE settings->>'autoList' WHEN 'true' THEN '{"newItems": "always"}'::jsonb WHEN 'false' THEN '{"newItems": "never"}'::jsonb ELSE '{}'::jsonb END;
  `.execute(db);
}
