import type {
  DelistPayload,
  DelistReason,
  DelistResult,
  ExternalListing,
  ExternalSale,
  ListingStatus,
  MarketplaceDescriptor,
} from '@openvend/contract';
import { sql } from 'kysely';
import { type Database, json } from '../db/index.js';
import type { Account, Item, ItemUpdate, Job, Listing, Photo, SaleSource } from '../db/schema.js';
import { ASKED_FOR, URGENT } from '../jobs/pacing.js';
import { type EnqueueSpec, type JobQueue, mayHaveActed } from '../jobs/queue.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import { listingReviewed, postTurnedUp, raiseAlert, resolveAlerts } from './alerts.js';
import { takesDown } from './take-down.js';
import { queuePush } from '../push/outbox.js';
import { htmlToText } from '../lib/text.js';

export interface ManualSaleInput {
  quantity?: number;
  priceCents?: number | null;
  soldAt?: Date;
  /** The listing it sold through, if it sold on a marketplace OpenVend tracks. */
  listingId?: string | null;
}

export interface SaleOutcome {
  duplicate: boolean;
  itemSoldOut: boolean;
  delistJobs: number;
}

/** A marketplace sale; payment is assumed made unless the marketplace says otherwise. */
export type SaleIn = Omit<ExternalSale, 'awaitingPayment'> & { awaitingPayment?: boolean };

export interface RelistTarget {
  listingId: string;
  marketplace: string;
  title: string;
  url: string | null;
  /**
   * OpenVend asked you to take this one down by hand, so it can't tell whether it is down:
   * relist it only if you did.
   */
  byHand: boolean;
}

export interface CancelOutcome {
  /** False when the sale was already cancelled: nothing changed. */
  cancelled: boolean;
  /** Quantity put back on the item. */
  restoredQuantity: number;
  /** The item is for sale again (status active, quantity above 0). */
  itemAvailable: boolean;
  /** Queued delist jobs that were called off before they ran. */
  delistsCalledOff: number;
  /** Listings OpenVend took down for this sale (or the one it sold on): relist these. */
  relistOn: RelistTarget[];
}

/** Where a listing came from. */
type ListingSource = Pick<Listing, 'marketplace' | 'account_id'>;

/** May still be up. */
export const LIVE = ['active', 'draft', 'unknown'] as const;

function delistJob(l: Listing, descriptor: MarketplaceDescriptor, reason: DelistReason): EnqueueSpec {
  const payload: DelistPayload = {
    accountId: l.account_id,
    listingId: l.id,
    externalId: l.external_id,
    reason,
    ...(l.url ? { url: l.url } : {}),
    ...(l.data.extra ? { extra: l.data.extra as Record<string, unknown> } : {}),
  };
  return {
    type: 'delist',
    executor: descriptor.executor,
    marketplace: l.marketplace,
    accountId: l.account_id,
    itemId: l.item_id,
    listingId: l.id,
    payload,
    // Through an API right away. In a browser it waits out the quiet hours, but goes first after,
    // unless it sold elsewhere and could sell a second time while it waits.
    ...(descriptor.pacing
      ? { priority: descriptor.pacing.urgentTakeDowns && reason === 'sold_elsewhere' ? URGENT : 1, maxAttempts: 3 }
      : { priority: 10 }),
    dedupeKey: `delist:${l.id}`,
  };
}

/** Orders this much older than their account in OpenVend are taken to be with the buyer. */
const OLD_ORDER_MS = 7 * 24 * 3600_000;

/**
 * Inventory rules: what a sale does to an item and its other listings.
 *
 * The core loop of OpenVend lives here: a sale on one marketplace decrements the item, and
 * when nothing is left, every other live listing of that item is queued for delisting.
 */
export class InventoryService {
  constructor(
    private readonly db: Database,
    private readonly queue: JobQueue,
    private readonly registry: MarketplaceRegistry,
  ) {}

  /** Record a marketplace-reported sale. Idempotent per (account, order, line). */
  async recordSale(
    trx: Database,
    accountId: string,
    input: SaleIn,
    source: SaleSource,
  ): Promise<SaleOutcome> {
    const sale = { ...input, awaitingPayment: input.awaitingPayment ?? false };
    const listing = await trx
      .selectFrom('listing')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('external_id', '=', sale.externalListingId)
      .forUpdate()
      .executeTakeFirst();
    const account = await trx
      .selectFrom('marketplace_account')
      .select(['marketplace', 'label', 'created_at'])
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow();

    if (listing && !sale.cancelled && (await this.matchToldSale(trx, listing.id, accountId, sale))) {
      return { duplicate: true, itemSoldOut: false, delistJobs: 0 };
    }
    const inserted = await trx
      .insertInto('sale_event')
      .values({
        account_id: accountId,
        marketplace: account.marketplace,
        listing_id: listing?.id ?? null,
        item_id: listing?.item_id ?? null,
        source,
        external_order_id: sale.orderId,
        external_line_id: sale.lineId,
        quantity: sale.quantity,
        price_cents: sale.price?.amountCents ?? null,
        currency: sale.price?.currency ?? null,
        cancelled: sale.cancelled,
        cancelled_at: sale.cancelled ? new Date() : null,
        awaiting_payment: !sale.cancelled && sale.awaitingPayment,
        sold_at: sale.soldAt,
        // The first look at an account finds old orders. Those of the last week may still wait.
        handed_over_at:
          !sale.awaitingPayment && new Date(sale.soldAt).getTime() < account.created_at.getTime() - OLD_ORDER_MS ? new Date() : null,
      })
      .onConflict((oc) =>
        oc.columns(['account_id', 'external_order_id', 'external_line_id']).doNothing(),
      )
      .returning('id')
      .executeTakeFirst();

    const none: SaleOutcome = { duplicate: !inserted, itemSoldOut: false, delistJobs: 0 };

    if (!inserted) {
      const known = await trx
        .selectFrom('sale_event')
        .select(['id', 'cancelled', 'awaiting_payment'])
        .where('account_id', '=', accountId)
        .where('external_order_id', '=', sale.orderId)
        .where('external_line_id', '=', sale.lineId)
        .executeTakeFirst();
      if (known && !known.cancelled) {
        if (sale.cancelled) {
          await this.cancelSaleIn(trx, known.id, `Order ${sale.orderId} on ${account.label} was cancelled`);
        } else if (known.awaiting_payment !== sale.awaitingPayment) {
          await trx.updateTable('sale_event').set({ awaiting_payment: sale.awaitingPayment }).where('id', '=', known.id).execute();
        }
      }
      return none;
    }
    // First seen already cancelled: nothing happened to the inventory.
    if (sale.cancelled) return none;
    // The first look at an account finds older orders too.
    if (new Date(sale.soldAt) >= account.created_at) await queuePush(trx, { saleId: inserted.id });

    if (!listing) {
      // An order from before the account was connected, for a listing that was gone by then: nothing to do.
      if (new Date(sale.soldAt) < account.created_at) return none;
      await raiseAlert(trx, {
        kind: 'unmatched_sale',
        message: `A sale on ${account.label} (listing ${sale.externalListingId}) isn't in OpenVend yet. Importing that account.`,
        accountId,
      });
      await this.enqueueImport(trx, accountId);
      return none;
    }

    const remaining = Math.max(0, (listing.quantity ?? 1) - sale.quantity);
    await trx
      .updateTable('listing')
      .set({
        quantity: remaining,
        ...(remaining === 0
          ? { status: 'sold', sold_at: sale.soldAt, delist_requested_at: null }
          : {}),
        updated_at: new Date(),
      })
      .where('id', '=', listing.id)
      .execute();

    if (!listing.item_id) {
      await raiseAlert(trx, {
        kind: 'unmatched_sale',
        message: `"${listing.title}" sold on ${account.label} but isn't linked to an item. Link it so OpenVend can take it down elsewhere.`,
        accountId,
        listingId: listing.id,
      });
      return none;
    }
    return this.applySaleToItem(trx, listing.item_id, sale.quantity, new Date(sale.soldAt), listing.id, inserted.id);
  }

  /** Someone said it sold before the marketplace did: that is the same sale, not a second one. */
  private async matchToldSale(trx: Database, listingId: string, accountId: string, sale: SaleIn): Promise<boolean> {
    const known = await trx
      .selectFrom('sale_event')
      .select('id')
      .where('account_id', '=', accountId)
      .where('external_order_id', '=', sale.orderId)
      .where('external_line_id', '=', sale.lineId)
      .executeTakeFirst();
    if (known) return false;
    const told = await trx
      .selectFrom('sale_event')
      .select(['id', 'price_cents', 'currency'])
      .where('listing_id', '=', listingId)
      .where('source', '=', 'manual')
      .where('external_order_id', 'is', null)
      .where('cancelled', '=', false)
      .where('quantity', '=', sale.quantity)
      // An order from after that is another one.
      .where('created_at', '>=', new Date(sale.soldAt))
      .orderBy('created_at')
      .executeTakeFirst();
    if (!told) return false;
    await trx
      .updateTable('sale_event')
      .set({
        external_order_id: sale.orderId,
        external_line_id: sale.lineId,
        price_cents: sale.price?.amountCents ?? told.price_cents,
        currency: sale.price?.currency ?? told.currency,
        awaiting_payment: sale.awaitingPayment ?? false,
        sold_at: sale.soldAt,
      })
      .where('id', '=', told.id)
      .execute();
    return true;
  }

  /** "It sold" from the app: in person, on an untracked marketplace, or on a tracked listing. */
  async recordManualSale(itemId: string, input: ManualSaleInput): Promise<SaleOutcome> {
    return this.db.transaction().execute(async (trx) => {
      const item = await trx.selectFrom('item').selectAll().where('id', '=', itemId).forUpdate().executeTakeFirst();
      if (!item) throw new NotFoundError('item');
      const quantity = input.quantity ?? 1;
      const soldAt = input.soldAt ?? new Date();
      let listing: Listing | undefined;
      if (input.listingId) {
        listing = await trx
          .selectFrom('listing')
          .selectAll()
          .where('id', '=', input.listingId)
          .where('item_id', '=', itemId)
          .executeTakeFirst();
        if (!listing) throw new NotFoundError('listing');
      }
      // It sold out, but the marketplace doesn't know yet: mark it sold there too.
      const soldOut = item.quantity <= quantity;
      const markThere = !!listing && soldOut && (await this.marksSold(trx, listing));
      if (listing && !markThere) {
        await trx
          .updateTable('listing')
          .set({ status: 'sold', sold_at: soldAt, delist_requested_at: null, updated_at: new Date() })
          .where('id', '=', listing.id)
          .execute();
      }
      const sale = await trx
        .insertInto('sale_event')
        .values({
          item_id: itemId,
          listing_id: listing?.id ?? null,
          account_id: listing?.account_id ?? null,
          marketplace: listing?.marketplace ?? null,
          source: 'manual',
          quantity,
          price_cents: input.priceCents ?? null,
          currency: item.currency,
          sold_at: soldAt,
          // Sold in person: the buyer walked off with it.
          handed_over_at: listing ? null : new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (listing && soldOut && this.registry.get(listing.marketplace)?.executor === 'worker') {
        await trx.updateTable('listing').set({ told_sale_id: sale.id }).where('id', '=', listing.id).execute();
      }
      return this.applySaleToItem(trx, itemId, quantity, soldAt, markThere ? null : (listing?.id ?? null), sale.id);
    });
  }

  /** Is this still up on a marketplace where OpenVend marks things sold through a browser? */
  private async marksSold(trx: Database, listing: Listing): Promise<boolean> {
    if (!(LIVE as readonly string[]).includes(listing.status) || this.registry.get(listing.marketplace)?.executor !== 'worker') return false;
    const account = await trx.selectFrom('marketplace_account').selectAll().where('id', '=', listing.account_id).executeTakeFirstOrThrow();
    return !!(await takesDown(trx, this.registry, account, 'sold_elsewhere'));
  }

  /** The sale someone told us of on this very listing, which the marketplace hasn't shown yet. */
  private async toldSale(trx: Database, listing: Pick<Listing, 'told_sale_id'> | undefined) {
    if (!listing?.told_sale_id) return undefined;
    return trx.selectFrom('sale_event').select('sold_at').where('id', '=', listing.told_sale_id).where('cancelled', '=', false).executeTakeFirst();
  }

  /** The marketplace shows it as sold now, as someone told us before. No new sale. */
  private async soldAsTold(trx: Database, listingId: string, soldAt: Date): Promise<void> {
    await trx
      .updateTable('listing')
      .set({ status: 'sold', sold_at: soldAt, delist_requested_at: null, told_sale_id: null, updated_at: new Date() })
      .where('id', '=', listingId)
      .execute();
    await this.callOffTakeDown(trx, listingId);
    await resolveAlerts(trx, { kinds: ['manual_delist', 'delist_failed'], listingId });
  }

  private async applySaleToItem(
    trx: Database,
    itemId: string,
    quantity: number,
    soldAt: Date,
    soldListingId: string | null,
    saleId: string | null,
  ): Promise<SaleOutcome> {
    const before = await trx.selectFrom('item').select('quantity').where('id', '=', itemId).forUpdate().executeTakeFirstOrThrow();
    const taken = Math.min(quantity, Math.max(0, before.quantity));
    if (saleId) await trx.updateTable('sale_event').set({ applied_quantity: taken }).where('id', '=', saleId).execute();
    const item = await trx
      .updateTable('item')
      .set({ quantity: before.quantity - taken, updated_at: new Date() })
      .where('id', '=', itemId)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (item.quantity > 0) return { duplicate: false, itemSoldOut: false, delistJobs: 0 };

    await trx
      .updateTable('item')
      .set({ status: 'sold', sold_at: soldAt, updated_at: new Date() })
      .where('id', '=', itemId)
      .execute();
    const delistJobs = await this.requestDelists(trx, item, {
      exceptListingId: soldListingId,
      reason: 'sold_elsewhere',
    });
    return { duplicate: false, itemSoldOut: true, delistJobs };
  }

  /**
   * The sale fell through (the buyer never paid, or the order was cancelled): put the item
   * back. Called from the app, and when a marketplace reports the order cancelled.
   */
  async cancelSale(saleId: string): Promise<CancelOutcome> {
    return this.db.transaction().execute(async (trx) => {
      const sale = await trx.selectFrom('sale_event').select('id').where('id', '=', saleId).executeTakeFirst();
      if (!sale) throw new NotFoundError('sale');
      return this.cancelSaleIn(trx, saleId, 'A sale was called off');
    });
  }

  async cancelSaleIn(trx: Database, saleId: string, why: string): Promise<CancelOutcome> {
    const nothing: CancelOutcome = { cancelled: false, restoredQuantity: 0, itemAvailable: false, delistsCalledOff: 0, relistOn: [] };
    const sale = await trx
      .updateTable('sale_event')
      .set({ cancelled: true, cancelled_at: new Date(), awaiting_payment: false })
      .where('id', '=', saleId)
      .where('cancelled', '=', false)
      .returningAll()
      .executeTakeFirst();
    if (!sale) return nothing;
    const done: CancelOutcome = { ...nothing, cancelled: true };
    await trx.updateTable('listing').set({ told_sale_id: null }).where('told_sale_id', '=', saleId).execute();

    // The listing it sold on: back the quantity out of a multi-quantity listing. A listing that
    // sold out has ended on the marketplace (eBay may relist it by itself, under a new id).
    let soldOn: Listing | undefined;
    if (sale.listing_id) {
      soldOn = await trx.selectFrom('listing').selectAll().where('id', '=', sale.listing_id).forUpdate().executeTakeFirst();
      if (soldOn?.status === 'sold') {
        await trx
          .updateTable('listing')
          .set({ status: 'ended', ended_at: new Date(), sold_at: null, updated_at: new Date() })
          .where('id', '=', soldOn.id)
          .execute();
      } else if (soldOn?.status === 'active' && soldOn.quantity !== null && !soldOn.delist_requested_at) {
        await trx
          .updateTable('listing')
          .set({ quantity: soldOn.quantity + sale.quantity, updated_at: new Date() })
          .where('id', '=', soldOn.id)
          .execute();
      }
    }

    if (!sale.item_id) return done;
    const item = await trx.selectFrom('item').selectAll().where('id', '=', sale.item_id).forUpdate().executeTakeFirst();
    if (!item) return done;

    if (item.status === 'archived') {
      await raiseAlert(trx, {
        kind: 'sale_cancelled',
        message: `${why}. "${item.title}" is archived, so OpenVend left it as it is.`,
        accountId: sale.account_id,
        itemId: item.id,
        listingId: sale.listing_id,
      });
      return done;
    }

    const quantity = item.quantity + sale.applied_quantity;
    const available = quantity > 0;
    await trx
      .updateTable('item')
      .set({
        quantity,
        ...(available && item.status === 'sold' ? { status: 'active', sold_at: null } : {}),
        updated_at: new Date(),
      })
      .where('id', '=', item.id)
      .execute();
    done.restoredQuantity = sale.applied_quantity;
    done.itemAvailable = available && item.status !== 'draft';

    if (available) {
      // Delists that haven't run yet are no longer wanted. One already running finishes; its
      // listing then shows up as ended below on the next cancellation, or in the app.
      const pending = await trx
        .updateTable('job')
        .set({ status: 'cancelled', finished_at: new Date(), updated_at: new Date(), lease_owner: null })
        .where('type', '=', 'delist')
        .where('item_id', '=', item.id)
        .where('status', '=', 'queued')
        // One that sold there all the same still has to be marked so.
        .where((eb) => eb.not(eb.exists(eb.selectFrom('listing').select('listing.id').whereRef('listing.id', '=', 'job.listing_id').where('told_sale_id', 'is not', null))))
        .returning(['listing_id', 'error'])
        .execute();
      done.delistsCalledOff = pending.length;
      const called = pending.map((j) => j.listing_id).filter((id): id is string => !!id);
      if (called.length) {
        await trx
          .updateTable('listing')
          .set({ delist_requested_at: null, updated_at: new Date() })
          .where('id', 'in', called)
          .execute();
      }
      // One that failed halfway may have come down all the same.
      const maybeDown = pending.filter(mayHaveActed).map((j) => j.listing_id).filter((id): id is string => !!id);
      if (maybeDown.length) {
        await trx.updateTable('listing').set({ taken_down_at: new Date() }).where('id', 'in', maybeDown).execute();
      }
      // Listings to put back up: the ones delisted since the sale, and the ones OpenVend asked
      // you to take down by hand (those reminders no longer apply).
      const byHand = await trx
        .selectFrom('alert')
        .select('listing_id')
        .where('kind', '=', 'manual_delist')
        .where('item_id', '=', item.id)
        .where('created_at', '>=', sale.created_at)
        .where('listing_id', 'is not', null)
        .execute();
      await resolveAlerts(trx, { kinds: ['manual_delist'], itemId: item.id });
      const byHandIds = [...new Set(byHand.map((a) => a.listing_id!))];
      if (byHandIds.length) {
        // No longer waiting to come down (this also brings back its take-down action). Whether it
        // did is unknown until the listing is read again.
        await trx
          .updateTable('listing')
          .set({ delist_requested_at: null, taken_down_at: new Date(), updated_at: new Date() })
          .where('id', 'in', byHandIds)
          .where('delist_requested_at', 'is not', null)
          .execute();
      }
      await this.forgetFailedTakeDowns(trx, item.id);
      const ended = await trx
        .selectFrom('listing')
        .select(['id', 'marketplace', 'title', 'url', 'status'])
        .where('item_id', '=', item.id)
        .where((eb) =>
          eb.or([
            eb.and([eb('status', '=', 'ended'), eb('ended_at', '>=', sale.created_at)]),
            ...(byHandIds.length ? [eb('id', 'in', byHandIds)] : []),
          ]),
        )
        .orderBy('marketplace')
        .execute();
      done.relistOn = ended.map((l) => ({
        listingId: l.id,
        marketplace: l.marketplace,
        title: l.title,
        url: l.url,
        // Ended is ended, whoever ended it; still "active" means only you know.
        byHand: l.status !== 'ended' && byHandIds.includes(l.id),
      }));
    }

    const nameOf = (m: string) => this.registry.get(m)?.displayName ?? m;
    const sure = [...new Set(done.relistOn.filter((l) => !l.byHand).map((l) => nameOf(l.marketplace)))];
    const maybe = [...new Set(done.relistOn.filter((l) => l.byHand).map((l) => nameOf(l.marketplace)))];
    const message = !available
      ? `${why}. "${item.title}" still has no quantity left, so it stays sold.`
      : `${why}. "${item.title}" is available again (quantity ${quantity}).` +
        (sure.length ? ` Relist it on ${sure.join(', ')}.` : '') +
        (maybe.length ? ` If you took it down from ${maybe.join(', ')} by hand, put it back up there.` : '');
    await raiseAlert(trx, {
      kind: 'sale_cancelled',
      message,
      accountId: sale.account_id,
      itemId: item.id,
      listingId: sale.listing_id,
    });
    return done;
  }

  /** The item is for sale again: listings that couldn't be taken down may stay up. */
  private async forgetFailedTakeDowns(trx: Database, itemId: string): Promise<void> {
    const failed = await trx
      .selectFrom('listing')
      .innerJoin('job', 'job.listing_id', 'listing.id')
      .distinctOn('listing.id')
      .select(['listing.id', 'job.status', 'job.error'])
      .where('listing.item_id', '=', itemId)
      .where('listing.delist_requested_at', 'is not', null)
      .where('listing.told_sale_id', 'is', null)
      .where('job.type', '=', 'delist')
      .orderBy('listing.id')
      .orderBy('job.created_at', 'desc')
      .execute();
    for (const l of failed) {
      if (l.status !== 'failed') continue;
      await trx
        .updateTable('listing')
        // It may have come down after all.
        .set({ delist_requested_at: null, ...(mayHaveActed(l) ? { taken_down_at: new Date() } : {}), updated_at: new Date() })
        .where('id', '=', l.id)
        .execute();
      await resolveAlerts(trx, { kinds: ['delist_failed'], listingId: l.id });
    }
  }

  /**
   * Ask for every other live listing of the item to come down. Automated marketplaces get a
   * delist job; the rest get a "do it by hand" alert. Returns the number of jobs queued.
   */
  async requestDelists(
    trx: Database,
    item: Pick<Item, 'id' | 'title'>,
    opts: { exceptListingId?: string | null; reason: DelistReason; listingIds?: string[] },
  ): Promise<number> {
    let q = trx
      .selectFrom('listing')
      .selectAll()
      .where('item_id', '=', item.id)
      .where('link_state', '=', 'linked')
      .where('status', 'in', [...LIVE]);
    if (opts.exceptListingId) q = q.where('id', '!=', opts.exceptListingId);
    if (opts.listingIds) q = q.where('id', 'in', opts.listingIds.length ? opts.listingIds : ['00000000-0000-0000-0000-000000000000']);
    const listings = await q.execute();

    let jobs = 0;
    for (const l of listings) {
      await trx
        .updateTable('listing')
        .set({ delist_requested_at: new Date(), updated_at: new Date() })
        .where('id', '=', l.id)
        .execute();
      const account = await trx.selectFrom('marketplace_account').selectAll().where('id', '=', l.account_id).executeTakeFirstOrThrow();
      const descriptor = await takesDown(trx, this.registry, account, opts.reason);
      if (descriptor) {
        await this.queue.enqueue(delistJob(l, descriptor, opts.reason), trx);
        jobs++;
      } else {
        await this.askToTakeDown(trx, l, item);
      }
    }
    return jobs;
  }

  /**
   * Ask for the live listings of many items to come down, where OpenVend can do that by itself. The
   * others are left alone: hundreds of alerts to do it by hand help nobody. Returns how many.
   */
  async takeDownAll(trx: Database, itemIds: readonly string[]): Promise<number> {
    const accounts = await trx.selectFrom('marketplace_account').selectAll().execute();
    let count = 0;
    for (const account of accounts) {
      const descriptor = await takesDown(trx, this.registry, account, 'manual');
      if (!descriptor) continue;
      const listings = await trx
        .updateTable('listing')
        .set({ delist_requested_at: new Date(), updated_at: new Date() })
        .where('account_id', '=', account.id)
        .where('item_id', '=', sql<string>`ANY(${itemIds}::uuid[])`)
        .where('link_state', '=', 'linked')
        .where('status', 'in', [...LIVE])
        .where('delist_requested_at', 'is', null)
        .returningAll()
        .execute();
      await this.queue.enqueueAll(listings.map((l) => delistJob(l, descriptor, 'manual')), trx);
      count += listings.length;
    }
    return count;
  }

  private askToTakeDown(trx: Database, l: Pick<Listing, 'id' | 'account_id' | 'marketplace' | 'url'>, item: Pick<Item, 'id' | 'title'>) {
    return raiseAlert(trx, {
      kind: 'manual_delist',
      message: `Take "${item.title}" down on ${this.registry.get(l.marketplace)?.displayName ?? l.marketplace} yourself${l.url ? `: ${l.url}` : '.'}`,
      accountId: l.account_id,
      itemId: item.id,
      listingId: l.id,
    });
  }

  /**
   * Taking listings down was switched off for this account, or its worker can't any more: hand
   * the ones still waiting over to a person.
   */
  async handBackTakeDowns(account: Account): Promise<void> {
    if (await takesDown(this.db, this.registry, account, 'sold_elsewhere')) return;
    await this.db.transaction().execute(async (trx) => {
      const waiting = await trx
        .updateTable('job')
        .set({ status: 'cancelled', finished_at: new Date(), updated_at: new Date() })
        .where('type', '=', 'delist')
        .where('account_id', '=', account.id)
        .where('status', '=', 'queued')
        .returning('listing_id')
        .execute();
      for (const { listing_id } of waiting) {
        if (!listing_id) continue;
        const l = await trx
          .selectFrom('listing')
          .innerJoin('item', 'item.id', 'listing.item_id')
          .select(['listing.id', 'listing.account_id', 'listing.marketplace', 'listing.url', 'item.id as itemId', 'item.title as itemTitle'])
          .where('listing.id', '=', listing_id)
          .where('listing.delist_requested_at', 'is not', null)
          .executeTakeFirst();
        if (l) await this.askToTakeDown(trx, l, { id: l.itemId, title: l.itemTitle });
      }
    });
  }

  async applyDelistResult(trx: Database, listingId: string, result: DelistResult, job: Pick<Job, 'id' | 'error'>): Promise<void> {
    const now = new Date();
    const told = await this.toldSale(trx, await trx.selectFrom('listing').select('told_sale_id').where('id', '=', listingId).executeTakeFirst());
    if (told) return this.soldAsTold(trx, listingId, told.sold_at);
    // Whatever the outcome, it is down now.
    await resolveAlerts(trx, { kinds: ['manual_delist', 'delist_failed'], listingId });
    // Without orders, "sold" may just as well be the seller's own doing: that is what was wanted.
    // The same if an earlier try got that far before it failed. Where a listing is hidden and not
    // marked sold, "sold" is an order: somebody bought it there.
    const seen = await trx.selectFrom('listing').selectAll().where('id', '=', listingId).executeTakeFirst();
    const there = seen && this.registry.get(seen.marketplace);
    const hides = there?.executor === 'worker' && there.takeDown === 'any';
    const byHand = !!seen && there?.executor === 'worker' && !hides;
    if (result.outcome === 'sold' && !mayHaveActed(job) && byHand) return this.cameDown(trx, seen);
    // A click that hides a listing can't have made it "sold", so there it is always a buyer.
    if (result.outcome === 'sold' && (hides || !mayHaveActed(job))) {
      const l = await trx
        .updateTable('listing')
        .set({ status: 'sold', sold_at: now, delist_requested_at: null, updated_at: now })
        .where('id', '=', listingId)
        .returning(['account_id', 'item_id', 'title', 'marketplace'])
        .executeTakeFirst();
      if (!l) return;
      // Taken down for another reason than a sale, the item has this one buyer. The order says the rest.
      const item = hides && l.item_id ? await trx.selectFrom('item').select('status').where('id', '=', l.item_id).executeTakeFirst() : undefined;
      if (hides) await this.checkSalesNow(trx, l.account_id, l.marketplace);
      if (item && item.status !== 'sold') return;
      await raiseAlert(trx, {
        kind: 'double_sale',
        message: `"${l.title}" sold on ${there?.displayName ?? l.marketplace} too before OpenVend could take it down. Two buyers may be waiting on one item.`,
        accountId: l.account_id,
        itemId: l.item_id,
        listingId,
        jobId: job.id,
      });
      return;
    }
    await trx
      .updateTable('listing')
      .set({ status: 'ended', ended_at: now, taken_down_at: now, delist_requested_at: null, updated_at: now })
      .where('id', '=', listingId)
      .execute();
  }

  /** A look at the orders, ahead of what else waits for this account. */
  private async checkSalesNow(trx: Database, accountId: string, marketplace: string): Promise<void> {
    const descriptor = this.registry.get(marketplace);
    if (!descriptor || !this.registry.supports(marketplace, 'check_sales')) return;
    const { job, created } = await this.queue.enqueue(
      { type: 'check_sales', executor: descriptor.executor, marketplace, accountId, payload: { accountId }, priority: ASKED_FOR, dedupeKey: `sales:${accountId}` },
      trx,
    );
    if (created || job.status !== 'queued') return;
    await trx
      .updateTable('job')
      .set({ priority: sql<number>`greatest(priority, ${ASKED_FOR}::int)`, run_after: sql<Date>`least(run_after, now())` })
      .where('id', '=', job.id)
      .where('status', '=', 'queued')
      .where((eb) => eb.or([eb('error', 'is', null), sql<boolean>`error->>'code' <> 'rate_limited'`]))
      .execute();
  }

  /**
   * A listing changed status without an order record (browser adapters see "sold" on the
   * listing itself). A sale becomes a synthetic, idempotent order. Returns false when it wasn't
   * news: the listing says "sold" because it was taken down for a sale elsewhere.
   */
  async applyStatusUpdate(
    trx: Database,
    listing: Listing,
    status: ListingStatus,
    source: SaleSource,
  ): Promise<boolean> {
    if (listing.status === status) return false;
    if (status === 'sold') {
      const told = source === 'worker' ? await this.toldSale(trx, listing) : undefined;
      if (told) {
        await this.soldAsTold(trx, listing.id, told.sold_at);
        return false;
      }
      // Marketplaces with orders report sales as such; there, "sold" always means it.
      const job = source === 'worker' ? await this.waitingTakeDown(trx, listing.id) : undefined;
      const ours = job ? mayHaveActed(job) : !!(listing.delist_requested_at ?? listing.taken_down_at);
      if (source === 'worker' && ours) {
        await this.cameDown(trx, listing);
        return false;
      }
      await this.recordSale(
        trx,
        listing.account_id,
        {
          externalListingId: listing.external_id,
          orderId: `status:${listing.external_id}`,
          lineId: `status:${listing.external_id}`,
          quantity: listing.quantity && listing.quantity > 0 ? listing.quantity : 1,
          soldAt: new Date().toISOString(),
          cancelled: false,
        },
        source,
      );
      if (job) {
        // Nobody had touched it yet, so someone bought it here as well.
        await raiseAlert(trx, {
          kind: 'double_sale',
          message: `"${listing.title}" sold here too before OpenVend could take it down. Two buyers may be waiting on one item.`,
          accountId: listing.account_id,
          itemId: listing.item_id,
          listingId: listing.id,
          jobId: job.id,
        });
        await this.callOffTakeDown(trx, listing.id);
      }
      return true;
    }
    const now = new Date();
    await trx
      .updateTable('listing')
      .set({
        status,
        ...(status === 'ended' ? { ended_at: now, delist_requested_at: null } : {}),
        updated_at: now,
      })
      .where('id', '=', listing.id)
      .execute();
    return true;
  }

  private waitingTakeDown(trx: Database, listingId: string) {
    return trx
      .selectFrom('job')
      .select(['id', 'error'])
      .where('type', '=', 'delist')
      .where('listing_id', '=', listingId)
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
  }

  private async callOffTakeDown(trx: Database, listingId: string): Promise<void> {
    await trx
      .updateTable('job')
      .set({ status: 'cancelled', finished_at: new Date(), updated_at: new Date() })
      .where('type', '=', 'delist')
      .where('listing_id', '=', listingId)
      .where('status', '=', 'queued')
      .execute();
  }

  /** A listing that was to come down now says "sold": someone, or OpenVend, marked it so. No new sale. */
  private async cameDown(trx: Database, listing: Listing): Promise<void> {
    // Read again after we knew. "Sold" is how it looks for good.
    if (listing.status === 'ended') return;
    const now = new Date();
    await trx
      .updateTable('listing')
      .set({ status: 'ended', ended_at: now, taken_down_at: now, delist_requested_at: null, updated_at: now })
      .where('id', '=', listing.id)
      .execute();
    await this.callOffTakeDown(trx, listing.id);
    await resolveAlerts(trx, { kinds: ['manual_delist', 'delist_failed'], listingId: listing.id });
    if (!listing.item_id) return;
    const item = await trx.selectFrom('item').select(['id', 'title', 'status', 'quantity']).where('id', '=', listing.item_id).executeTakeFirst();
    if (item?.status !== 'active' || item.quantity < 1) return;
    // The item is for sale, so this could also be a buyer. Only a person knows.
    const name = this.registry.get(listing.marketplace)?.displayName ?? listing.marketplace;
    await raiseAlert(trx, {
      kind: 'unmatched_sale',
      message: `"${item.title}" is marked sold on ${name}. OpenVend had asked for it to come down there, so it didn't count this as a sale. If it did sell there, mark the item sold.`,
      accountId: listing.account_id,
      itemId: item.id,
    });
  }

  /** Link a reviewed listing to an existing item. A listing that already sold counts as a sale. */
  async linkListing(listingId: string, itemId: string, opts: { onlyFromReview?: boolean } = {}): Promise<Listing> {
    return this.db.transaction().execute(async (trx) => {
      const item = await trx.selectFrom('item').select(['id', 'status']).where('id', '=', itemId).executeTakeFirst();
      if (!item) throw new NotFoundError('item');
      const listing = await trx
        .updateTable('listing')
        .set({ item_id: itemId, link_state: 'linked', match_candidates: json([]), rejected_items: [], ...READ_DETAILS_AGAIN, updated_at: new Date() })
        .where('id', '=', listingId)
        .$if(!!opts.onlyFromReview, (q) => q.where('link_state', '=', 'review'))
        .returningAll()
        .executeTakeFirst();
      if (!listing) throw new NotFoundError('listing');
      await this.fillMissingFromListing(trx, itemId, listing.data as Partial<ExternalListing>, listing);
      await this.afterLink(trx, listing, item.status);
      await listingReviewed(trx, listing);
      if (listing.status !== 'ended') await postTurnedUp(trx, itemId, listing.account_id);
      return listing;
    });
  }

  /**
   * Turn a reviewed listing into a new item. `notItems`: a person said it is none of these, otherwise none
   * of its candidates. Null: nobody was asked, so it may still turn out to be one of them.
   */
  async createItemFromListing(listingId: string, notItems?: readonly string[] | null): Promise<{ item: Item; listing: Listing }> {
    return this.db.transaction().execute(async (trx) => {
      const listing = await trx.selectFrom('listing').selectAll().where('id', '=', listingId).forUpdate().executeTakeFirst();
      if (!listing) throw new NotFoundError('listing');
      if (listing.item_id) throw new ConflictError('Listing is already linked to an item');
      if (notItems === null && listing.link_state !== 'review') throw new ConflictError('Listing is no longer under review');
      const item = await this.createItem(trx, listing.data as unknown as ExternalListing, listing.status, listing);
      // Or it would come back as a possible duplicate, once its photos are here.
      const others = [...new Set([...listing.rejected_items, ...(notItems === undefined ? listing.match_candidates.map((c) => c.itemId) : (notItems ?? []))])];
      if (others.length) await keepApart(trx, item.id, others);
      const linked = await trx
        .updateTable('listing')
        .set({ item_id: item.id, link_state: 'linked', match_candidates: json([]), rejected_items: [], ...READ_DETAILS_AGAIN, updated_at: new Date() })
        .where('id', '=', listingId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await listingReviewed(trx, linked);
      return { item, listing: linked };
    });
  }

  private async afterLink(trx: Database, listing: Listing, itemStatus: Item['status']): Promise<void> {
    if (listing.status === 'sold' && itemStatus !== 'sold') {
      const sales = await trx
        .selectFrom('sale_event')
        .select(['id', 'quantity', 'sold_at'])
        .where('listing_id', '=', listing.id)
        .where('cancelled', '=', false)
        .where('item_id', 'is', null)
        .orderBy('sold_at')
        .execute();
      await trx
        .updateTable('sale_event')
        .set({ item_id: listing.item_id })
        .where('listing_id', '=', listing.id)
        .where('item_id', 'is', null)
        .execute();
      if (!sales.length) {
        await this.applySaleToItem(trx, listing.item_id!, 1, listing.sold_at ?? new Date(), listing.id, null);
      }
      for (const sale of sales) {
        await this.applySaleToItem(trx, listing.item_id!, sale.quantity, sale.sold_at, listing.id, sale.id);
      }
    } else if (listing.status === 'active' && itemStatus === 'sold') {
      await raiseAlert(trx, {
        kind: 'listing_for_sold_item',
        message: `"${listing.title}" is live on ${listing.marketplace} but its item is marked sold.`,
        accountId: listing.account_id,
        itemId: listing.item_id,
        listingId: listing.id,
      });
    }
  }

  /** Create an item (and its photo records) from a marketplace listing. */
  async createItem(trx: Database, ext: ExternalListing, status: ListingStatus, from: ListingSource): Promise<Item> {
    const item = await trx
      .insertInto('item')
      .values({
        title: ext.title,
        description: ext.description ? htmlToText(ext.description) : '',
        sku: ext.sku ?? null,
        price_cents: ext.price?.amountCents ?? null,
        currency: ext.price?.currency ?? 'USD',
        quantity: status === 'sold' ? 0 : Math.max(1, ext.quantity ?? 1),
        condition: ext.condition ?? null,
        brand: ext.brand ?? null,
        size: ext.size ?? null,
        category: ext.category ?? null,
        status: status === 'sold' ? 'sold' : status === 'draft' ? 'draft' : 'active',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.addPhotosFromUrls(trx, item.id, ext.photoUrls ?? [], from);
    return item;
  }

  /** Photo records (downloaded later by `fetch_photo` jobs) for a marketplace's photo URLs. */
  private async addPhotosFromUrls(trx: Database, itemId: string, urls: readonly string[], from: ListingSource, first = 0): Promise<void> {
    for (const [i, url] of urls.entries()) {
      const photo = await trx
        .insertInto('photo')
        .values({ item_id: itemId, position: first + i, source_url: url })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.fetchPhoto(trx, itemId, photo.id, from);
    }
  }

  /** With `url`: a larger version of a photo that is stored already. */
  private async fetchPhoto(trx: Database, itemId: string, photoId: string, from: ListingSource, url?: string): Promise<void> {
    await this.queue.enqueue(
      { ...this.photoJob(from), payload: { photoId, ...(url ? { url } : {}) }, itemId, priority: -5, dedupeKey: `photo:${photoId}` },
      trx,
    );
  }

  /** The cover of a listing under review, before the photos of items: a person needs it to decide. */
  async fetchCover(trx: Database, listing: ListingSource & { id: string }): Promise<void> {
    await this.queue.enqueue(
      { ...this.photoJob(listing), payload: {}, listingId: listing.id, priority: -4, dedupeKey: `cover:${listing.id}` },
      trx,
    );
  }

  marketplaceName(id: string): string {
    return this.registry.get(id)?.displayName ?? id;
  }

  private photoJob(from: ListingSource) {
    // Paced marketplaces: spaced out by the runner, and none while the account is paused.
    const paced = this.registry.get(from.marketplace)?.pacing;
    return {
      type: 'fetch_photo',
      executor: 'server' as const,
      ...(paced ? { marketplace: from.marketplace, accountId: from.account_id } : {}),
    };
  }

  /**
   * An import from a list brings only the cover (`known`), and often a small copy of it. Now that the
   * listing's own page showed all its photos, get the cover in full, and add the others unless a person
   * has changed the item's photos since.
   */
  async completePhotos(trx: Database, itemId: string, known: readonly string[], urls: readonly string[], from: ListingSource): Promise<void> {
    const fresh = new Map(urls.map((u) => [photoName(u), u]));
    const photos = await trx.selectFrom('photo').selectAll().where('item_id', '=', itemId).orderBy('position').execute();
    for (const p of photos) {
      const url = p.source_url ? fresh.get(photoName(p.source_url)) : undefined;
      if (!url || url === p.source_url) continue;
      if (p.storage_key) {
        if (isSmall(p)) await this.fetchPhoto(trx, itemId, p.id, from, url);
        continue;
      }
      // Its address may have expired before its turn to download came.
      await trx.updateTable('photo').set({ source_url: url }).where('id', '=', p.id).execute();
      await this.fetchPhoto(trx, itemId, p.id, from);
    }
    const [cover] = photos;
    if (photos.length !== 1 || !cover?.source_url) return;
    const name = photoName(cover.source_url);
    if (!fresh.delete(name)) {
      if (!known.some((u) => photoName(u) === name)) return;
      // The list shows its own copy of the cover, which comes first on the page.
      const [first] = urls;
      if (first && fresh.delete(photoName(first)) && cover.storage_key && isSmall(cover)) await this.fetchPhoto(trx, itemId, cover.id, from, first);
    }
    await this.addPhotosFromUrls(trx, itemId, [...fresh.values()], from, cover.position + 1);
  }

  /**
   * When a listing links to an existing item, fill in what the item is missing from the
   * listing: photos if it has none, and empty detail fields. Never overwrites anything.
   */
  async fillMissingFromListing(trx: Database, itemId: string, ext: Partial<ExternalListing>, from: ListingSource): Promise<void> {
    const item = await trx.selectFrom('item').selectAll().where('id', '=', itemId).executeTakeFirst();
    if (!item) return;
    const set: ItemUpdate = {};
    if (!item.description && ext.description) set.description = htmlToText(ext.description);
    if (item.price_cents === null && ext.price) {
      set.price_cents = ext.price.amountCents;
      set.currency = ext.price.currency;
    }
    if (!item.condition && ext.condition) set.condition = ext.condition;
    if (!item.brand && ext.brand) set.brand = ext.brand;
    if (!item.size && ext.size) set.size = ext.size;
    if (!item.category && ext.category) set.category = ext.category;
    if (Object.keys(set).length) {
      await trx.updateTable('item').set({ ...set, updated_at: new Date() }).where('id', '=', itemId).execute();
    }
    const hasPhoto = await trx.selectFrom('photo').select('id').where('item_id', '=', itemId).limit(1).executeTakeFirst();
    if (!hasPhoto && ext.photoUrls?.length) await this.addPhotosFromUrls(trx, itemId, ext.photoUrls, from);
  }

  async enqueueImport(trx: Database, accountId: string): Promise<void> {
    const account = await trx
      .selectFrom('marketplace_account')
      .select(['marketplace'])
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow();
    const descriptor = this.registry.get(account.marketplace);
    if (!descriptor || !this.registry.supports(account.marketplace, 'import_listings')) return;
    // The payload is completed (known listing ids) when the job is claimed.
    await this.queue.enqueue(
      {
        type: 'import_listings',
        executor: descriptor.executor,
        marketplace: account.marketplace,
        accountId,
        payload: { accountId },
        dedupeKey: `import:${accountId}`,
      },
      trx,
    );
  }
}

/** Remember that these are different items, so nobody is asked again. */
export async function keepApart(db: Database, itemId: string, others: readonly string[]): Promise<void> {
  await sql`
    INSERT INTO item_distinct (a, b)
    SELECT least(id, ${itemId}::uuid), greatest(id, ${itemId}::uuid) FROM item WHERE id = ANY(${others}::uuid[]) AND id <> ${itemId}
    ON CONFLICT DO NOTHING
  `.execute(db);
}

/** For a listing that gets another item: the photo addresses from its first reading have expired. */
const READ_DETAILS_AGAIN = { details_read_at: null, details_tries: 0 };

/** Smaller than what a listing's own page shows, going by the longest side. Not measured counts too: a photo is only ever replaced by a larger one. */
const isSmall = (p: Photo) => (p.long_side ?? 0) < 800;

/** What stays the same in a photo's address when the size or the signature in it changes. */
export function photoName(url: string): string {
  return URL.canParse(url) ? new URL(url).pathname.split('/').at(-1)! : url;
}

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}
