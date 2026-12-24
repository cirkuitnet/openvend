import { sql } from 'kysely';
import type { Database } from '../db/index.js';

const DIGITS = 4;
/** Any number that no other lock uses. */
const LOCK = 730_212;

export interface SkuSettings {
  prefix: string;
  /** Number new items that come without a SKU. */
  automatic: boolean;
}

export async function skuSettings(db: Database): Promise<SkuSettings> {
  const row = await db.selectFrom('sku_settings').select(['prefix', 'automatic']).executeTakeFirst();
  return row ?? { prefix: 'OV-', automatic: true };
}

/** One above the highest number in use with this prefix. Starts at OV-0001. */
export async function nextSku(db: Database, prefix: string): Promise<string> {
  const row = await db
    .selectFrom('item')
    .select(sql<string | null>`max(substr(sku, ${prefix.length + 1}::int)::bigint)`.as('n'))
    .where(sql<boolean>`lower(left(sku, ${prefix.length}::int)) = lower(${prefix})`)
    // Up to 12 digits: more is a barcode, not a count.
    .where(sql<boolean>`substr(sku, ${prefix.length + 1}::int) ~ '^[0-9]{1,12}$'`)
    .executeTakeFirst();
  return prefix + String(BigInt(row?.n ?? 0) + 1n).padStart(DIGITS, '0');
}

/** The SKU for an item being created without one, unless that is switched off. Items saved at once wait for each other. */
export async function automaticSku(trx: Database): Promise<string | null> {
  const { prefix, automatic } = await skuSettings(trx);
  if (!automatic) return null;
  await sql`SELECT pg_advisory_xact_lock(${LOCK}::bigint)`.execute(trx);
  return nextSku(trx, prefix);
}
