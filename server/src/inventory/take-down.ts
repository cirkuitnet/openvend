import { type DelistReason, type MarketplaceDescriptor, type MarketplaceJobType } from '@openvend/contract';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import type { Account } from '../db/schema.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';

/** Stored in `marketplace_account.settings`. */
export interface TakeDownSettings {
  /** Browser marketplaces: mark a listing sold there when its item sells elsewhere. On unless switched off. */
  takeDown?: boolean;
}

export type TakeDownAccount = Pick<Account, 'id' | 'marketplace' | 'worker_id' | 'settings'>;

/** Is there a worker for this account that has said it can do such jobs? Older ones may not. With `seenSince`: one that checked in after that. */
export async function workerCan(db: Database, account: TakeDownAccount, jobType: MarketplaceJobType, seenSince?: Date): Promise<boolean> {
  const { rows } = await sql`
    SELECT 1 FROM worker
    WHERE revoked_at IS NULL
      AND (${account.worker_id}::uuid IS NULL OR id = ${account.worker_id}::uuid)
      AND (account_ids IS NULL OR ${account.id}::uuid = ANY(account_ids))
      AND capabilities @> ${JSON.stringify([{ marketplace: account.marketplace, jobTypes: [jobType] }])}::jsonb
      ${seenSince ? sql`AND last_seen_at > ${seenSince}` : sql``}
    LIMIT 1
  `.execute(db);
  return rows.length > 0;
}

/** Can someone choose to have listings taken down on this account? Not a choice for APIs: those always do it. */
export async function canChooseTakeDown(db: Database, registry: MarketplaceRegistry, account: TakeDownAccount): Promise<boolean> {
  return (
    registry.get(account.marketplace)?.executor === 'worker' &&
    registry.supports(account.marketplace, 'delist') &&
    (await workerCan(db, account, 'delist'))
  );
}

export const takeDownOn = (account: Pick<Account, 'settings'>): boolean => (account.settings as TakeDownSettings).takeDown !== false;

/**
 * Does OpenVend take this listing down itself, or ask a person? Not where someone switched it off. Through
 * a browser, only for what did sell where all it can do is mark things sold (`takeDown` in the descriptor).
 */
export async function takesDown(
  db: Database,
  registry: MarketplaceRegistry,
  account: TakeDownAccount,
  reason: DelistReason,
): Promise<MarketplaceDescriptor | null> {
  const descriptor = registry.get(account.marketplace);
  if (!descriptor || !registry.supports(account.marketplace, 'delist')) return null;
  if (descriptor.executor === 'server') return descriptor;
  const on = (reason === 'sold_elsewhere' || descriptor.takeDown === 'any') && takeDownOn(account);
  return on && (await workerCan(db, account, 'delist')) ? descriptor : null;
}
