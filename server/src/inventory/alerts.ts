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
  | 'job_failed';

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
