import { type SqlBool, sql } from 'kysely';
import type { Database } from '../db/index.js';

export type AlertKind =
  /** A marketplace session or token needs a human to log in again. */
  | 'auth_required'
  /** A marketplace showed a checkpoint/captcha/block. The account is paused. */
  | 'checkpoint'
  /** Imported listings wait for a human to link them or make them items. */
  | 'import_review'
  /** A delist job gave up. The listing is still up. */
  | 'delist_failed'
  /** No adapter can delist on this marketplace; do it by hand. */
  | 'manual_delist'
  /** A listing OpenVend tried to delist had already sold there too. */
  | 'double_sale'
  /** A sale arrived for a listing that isn't linked to an item. */
  | 'unmatched_sale'
  /** An order was cancelled after OpenVend acted on it. */
  | 'sale_cancelled'
  /** A live listing points at an item OpenVend thinks is sold. */
  | 'listing_for_sold_item'
  /** A marketplace takes no new listings for now (a selling limit). Posting goes on by itself. */
  | 'post_limit'
  /** An account lists items, but a person has to choose how to ship, get paid and take returns first. */
  | 'posting_setup'
  /** A visit to renew listings went wrong. The next is a day later. */
  | 'renew_failed'
  | 'job_failed';

/** Posts that fail used to raise alerts. They are under "To fix" now, so what is left of those stays out of sight. */
export const STILL_AN_ALERT = sql<SqlBool>`NOT (kind = 'post_failed' AND resolved_at IS NULL)`;

export interface AlertSpec {
  kind: AlertKind;
  message: string;
  accountId?: string | null;
  itemId?: string | null;
  listingId?: string | null;
  jobId?: string | null;
}

/** Raise an alert unless an identical open one (same kind and subject) already exists. */
export async function raiseAlert(db: Database, spec: AlertSpec): Promise<void> {
  const open = await db
    .selectFrom('alert')
    .select('id')
    .where('kind', '=', spec.kind)
    .where('resolved_at', 'is', null)
    .where('account_id', spec.accountId ? '=' : 'is', spec.accountId ?? null)
    .where('item_id', spec.itemId ? '=' : 'is', spec.itemId ?? null)
    .where('listing_id', spec.listingId ? '=' : 'is', spec.listingId ?? null)
    .executeTakeFirst();
  if (open) return;
  await db
    .insertInto('alert')
    .values({
      kind: spec.kind,
      message: spec.message,
      account_id: spec.accountId ?? null,
      item_id: spec.itemId ?? null,
      listing_id: spec.listingId ?? null,
      job_id: spec.jobId ?? null,
    })
    .execute();
}

/** Close open alerts whose cause is gone. */
export async function resolveAlerts(
  db: Database,
  where: { kinds: AlertKind[]; accountId?: string; listingId?: string; itemId?: string },
): Promise<void> {
  let q = db
    .updateTable('alert')
    .set({ resolved_at: new Date() })
    .where('kind', 'in', where.kinds)
    .where('resolved_at', 'is', null);
  if (where.accountId) q = q.where('account_id', '=', where.accountId);
  if (where.listingId) q = q.where('listing_id', '=', where.listingId);
  if (where.itemId) q = q.where('item_id', '=', where.itemId);
  await q.execute();
}

/** An item turned out to be up on an account, so whatever went wrong while posting it is settled. */
export async function postTurnedUp(db: Database, itemId: string, accountId: string): Promise<void> {
  await db
    .updateTable('item_marketplace')
    .set({ post_error: null, updated_at: new Date() })
    .where('item_id', '=', itemId)
    .where('account_id', '=', accountId)
    .where('post_error', 'is not', null)
    .execute();
}

/** A listing left the review queue: close its alerts, and the account's when it was the last. */
export async function listingReviewed(db: Database, listing: { id: string; account_id: string }): Promise<void> {
  await resolveAlerts(db, { kinds: ['unmatched_sale'], listingId: listing.id });
  const waiting = await db
    .selectFrom('listing')
    .select('id')
    .where('account_id', '=', listing.account_id)
    .where('link_state', '=', 'review')
    // Those aren't shown: see matches.ts.
    .where((eb) => eb.or([eb('status', '!=', 'ended'), sql<SqlBool>`match_candidates <> '[]'::jsonb`]))
    .limit(1)
    .executeTakeFirst();
  if (!waiting) await resolveAlerts(db, { kinds: ['import_review'], accountId: listing.account_id });
}
