import { type Kysely, sql } from 'kysely';

/**
 * A newly connected account now starts with "Only items I pick" on every marketplace. Accounts from
 * before keep what they had: eBay listed new items by itself, the others listed nothing, unless someone
 * chose otherwise. So that choice is written down for them. Mercari came with this rule, and has it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    UPDATE marketplace_account
    SET settings = jsonb_build_object('listItems', marketplace IN ('ebay', 'mercari'), 'autoList', marketplace = 'ebay') || coalesce(settings, '{}'::jsonb)
  `.execute(db);
}

/** Which of them were written by this can't be told afterwards, and they say what the account does. */
export async function down(): Promise<void> {}
