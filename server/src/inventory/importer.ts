import type { ExternalListing, ImportListingsResult } from '@openvend/contract';
import { type Database, json } from '../db/index.js';
import type { ImportStats, Listing } from '../db/schema.js';
import { raiseAlert } from './alerts.js';
import { type MatchableItem, decideMatch } from './matcher.js';
import type { InventoryService } from './service.js';

/**
 * Applies an import result (the full or partial list of a marketplace account's listings)
 * to the inventory:
 *
 * - known listing: refresh its fields and status (a status change to sold is a sale)
 * - unknown listing whose SKU matches an item: link it
 * - unknown listing that looks like an existing item: park it for review with candidates
 * - unknown listing that matches nothing: create a new item from it, photos included
 * - complete result: known active listings that are missing are marked ended
 */
export class Importer {
  constructor(private readonly inventory: InventoryService) {}

  async apply(
    trx: Database,
    accountId: string,
    result: ImportListingsResult,
    opts: { jobId?: string | null; source: 'api' | 'worker' },
  ): Promise<ImportStats> {
    const stats: ImportStats = {
      seen: 0,
      updated: 0,
      linkedBySku: 0,
      createdItems: 0,
      needsReview: 0,
      ended: 0,
      sold: 0,
    };
    const account = await trx
      .selectFrom('marketplace_account')
      .selectAll()
      .where('id', '=', accountId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    const existing = new Map<string, Listing>();
    for (const l of await trx.selectFrom('listing').selectAll().where('account_id', '=', accountId).execute()) {
      existing.set(l.external_id, l);
    }

    // Fuzzy candidates: unsold items without a live listing on this same account.
    const busy = new Set(
      [...existing.values()]
        .filter((l) => l.item_id && (l.status === 'active' || l.status === 'draft'))
        .map((l) => l.item_id!),
    );
    const candidates: MatchableItem[] = (
      await trx
        .selectFrom('item')
        .select(['id', 'sku', 'title', 'brand', 'size', 'price_cents'])
        .where('status', 'in', ['active', 'draft'])
        .execute()
    ).filter((i) => !busy.has(i.id));

    const seen = new Set<string>();
    for (const ext of result.listings) {
      if (seen.has(ext.externalId)) continue;
      seen.add(ext.externalId);
      stats.seen++;

      const prev = existing.get(ext.externalId);
      if (prev) {
        await this.refresh(trx, prev, ext, opts.source, stats);
        continue;
      }
      // Ended or sold listings we never tracked are history, not inventory.
      if (ext.status !== 'active' && ext.status !== 'draft') continue;

      await this.importNew(trx, accountId, account.marketplace, ext, candidates, stats);
    }

    if (result.complete) {
      for (const prev of existing.values()) {
        if (seen.has(prev.external_id) || prev.status !== 'active') continue;
        await trx
          .updateTable('listing')
          .set({ status: 'ended', ended_at: new Date(), delist_requested_at: null, updated_at: new Date() })
          .where('id', '=', prev.id)
          .execute();
        stats.ended++;
      }
    }

    await trx
      .updateTable('marketplace_account')
      .set({ last_import_at: new Date(), updated_at: new Date() })
      .where('id', '=', accountId)
      .execute();
    await trx
      .insertInto('import_run')
      .values({ account_id: accountId, job_id: opts.jobId ?? null, complete: result.complete, stats: json(stats) })
      .execute();

    if (stats.needsReview > 0) {
      await raiseAlert(trx, {
        kind: 'import_review',
        message: `${account.label}: imported listings look like items you already have. Confirm or create them.`,
        accountId,
      });
    }
    return stats;
  }

  private async refresh(
    trx: Database,
    prev: Listing,
    ext: ExternalListing,
    source: 'api' | 'worker',
    stats: ImportStats,
  ): Promise<void> {
    await trx
      .updateTable('listing')
      .set({
        title: ext.title,
        url: ext.url ?? prev.url,
        price_cents: ext.price?.amountCents ?? prev.price_cents,
        currency: ext.price?.currency ?? prev.currency,
        sku: ext.sku ?? prev.sku,
        // Summary-only results (known listings) omit detail fields; keep what we had.
        data: json({
          ...prev.data,
          ...stripUndefined(ext),
          ...(ext.photoUrls.length ? {} : { photoUrls: prev.data.photoUrls ?? [] }),
        }),
        last_seen_at: new Date(),
        updated_at: new Date(),
        ...(ext.quantity !== undefined && ext.status === prev.status ? { quantity: ext.quantity } : {}),
        ...(ext.listedAt ? { listed_at: ext.listedAt } : {}),
      })
      .where('id', '=', prev.id)
      .execute();
    stats.updated++;
    if (ext.status !== prev.status) {
      if (ext.status === 'sold') stats.sold++;
      if (ext.status === 'ended') stats.ended++;
      await this.inventory.applyStatusUpdate(trx, prev, ext.status, source);
    }
  }

  private async importNew(
    trx: Database,
    accountId: string,
    marketplace: string,
    ext: ExternalListing,
    candidates: MatchableItem[],
    stats: ImportStats,
  ): Promise<void> {
    const base = {
      account_id: accountId,
      marketplace,
      external_id: ext.externalId,
      url: ext.url ?? null,
      status: ext.status,
      title: ext.title,
      price_cents: ext.price?.amountCents ?? null,
      currency: ext.price?.currency ?? null,
      quantity: ext.quantity ?? null,
      sku: ext.sku ?? null,
      data: json(stripUndefined(ext)),
      listed_at: ext.listedAt ?? null,
    };

    // SKU links across every item, sold and archived included: a SKU is an explicit claim.
    if (ext.sku) {
      const bySku = await trx
        .selectFrom('item')
        .select(['id', 'status', 'title'])
        .where((eb) => eb(eb.fn('lower', ['sku']), '=', ext.sku!.trim().toLowerCase()))
        .executeTakeFirst();
      if (bySku) {
        const listing = await trx
          .insertInto('listing')
          .values({ ...base, item_id: bySku.id, link_state: 'linked' })
          .returning('id')
          .executeTakeFirstOrThrow();
        stats.linkedBySku++;
        await this.inventory.fillMissingFromListing(trx, bySku.id, ext);
        if (bySku.status === 'sold' && ext.status === 'active') {
          await raiseAlert(trx, {
            kind: 'listing_for_sold_item',
            message: `"${ext.title}" is live on ${marketplace} but its item is marked sold.`,
            accountId,
            itemId: bySku.id,
            listingId: listing.id,
          });
        }
        return;
      }
    }

    const decision = decideMatch(ext, candidates);
    if (decision.kind === 'review') {
      await trx
        .insertInto('listing')
        .values({ ...base, item_id: null, link_state: 'review', match_candidates: json(decision.candidates) })
        .execute();
      stats.needsReview++;
      return;
    }
    if (decision.kind === 'link') {
      await trx.insertInto('listing').values({ ...base, item_id: decision.itemId, link_state: 'linked' }).execute();
      stats.linkedBySku++;
      await this.inventory.fillMissingFromListing(trx, decision.itemId, ext);
      return;
    }
    const item = await this.inventory.createItem(trx, ext, ext.status);
    await trx.insertInto('listing').values({ ...base, item_id: item.id, link_state: 'linked' }).execute();
    stats.createdItems++;
    // Later listings in the same import may be the same item cross-posted twice.
    candidates.push({
      id: item.id,
      sku: item.sku,
      title: item.title,
      brand: item.brand,
      size: item.size,
      price_cents: item.price_cents,
    });
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
