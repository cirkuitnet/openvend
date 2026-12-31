import { type Kysely, sql } from 'kysely';

const BROWSER_WORDS = '^(locator|page|frame|elementHandle|browser|browserContext|keyboard|mouse)\\.\\w+: |Timeout \\d+ ?ms exceeded';
const READABLE = "The marketplace's page didn't respond the way it usually does. Try again later.";

/**
 * Errors kept from before a worker's failure was put in words for a person: "locator.click: Timeout
 * 20000ms exceeded." said nothing to anyone. They get the words such a failure has now.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE item_marketplace SET post_error = ${READABLE} WHERE post_error ~ ${BROWSER_WORDS}`.execute(db);
  await sql`UPDATE job SET error = jsonb_set(error, '{message}', to_jsonb(${READABLE}::text)) WHERE error->>'message' ~ ${BROWSER_WORDS}`.execute(db);
  await sql`UPDATE alert SET message = regexp_replace(message, '(locator|page|frame)\\.\\w+: Timeout \\d+ ?ms exceeded\\.?', 'the page didn''t respond.') WHERE message ~ ${BROWSER_WORDS} AND resolved_at IS NULL`.execute(db);
}

/** The browser's words are gone, and nobody misses them. */
export async function down(): Promise<void> {}
