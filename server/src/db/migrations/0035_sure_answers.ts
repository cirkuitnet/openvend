import { type Kysely, sql } from 'kysely';

/**
 * Until now every answer of the AI that is needed waited for a person. Have it look once more at those,
 * so that what an item says itself can go through. What people chose stays. Not a model that is paid by use: there they wait as before.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE item_answers SET asked_about = NULL WHERE jsonb_array_length(COALESCE(details->'check', '[]')) > 0
    AND EXISTS (SELECT 1 FROM ai_settings WHERE provider = 'custom')`.execute(db);
}
