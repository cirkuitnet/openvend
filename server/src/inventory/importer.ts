import type { ExternalListing, ImportListingsResult } from '@openvend/contract';
import { type Database, json } from '../db/index.js';
import type { ImportStats, Listing } from '../db/schema.js';
import { MAY_BE_UP } from '../jobs/queue.js';
import { postTurnedUp, raiseAlert } from './alerts.js';
import { MatchIndex, decideMatch } from './matcher.js';
import { importedRenewal, renewalColumns } from './renew.js';
import { type InventoryService, photoName } from './service.js';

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
    result: Omit<ImportListingsResult, 'confirmed'> & { confirmed?: boolean },
    opts: {
      jobId?: string | null;
      source: 'api' | 'worker';
      /** Totals of the parts of this run that were applied before. */
      before?: ImportStats;
      /** More of this run is to come. */
      partial?: boolean;
      /** How many listings there will be. Null: the marketplace doesn't say. */
      expected?: number | null;
      /** Sold listings were left out, so that none of them can turn up here. */
      unsoldOnly?: boolean;
    },
  ): Promise<ImportStats> {
    const stats: ImportStats = opts.before
      ? { ...opts.before }
      : { seen: 0, updated: 0, linkedBySku: 0, createdItems: 0, needsReview: 0, ended: 0, sold: 0 };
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

    // Fuzzy candidates: unsold items without a live listing on this same account, and whatever OpenVend
    // may have put up there itself, sold since or not. A first import that takes days still compares
    // with what it created itself: the same item may be listed twice.
    const importingSince = account.import_finished_at ? null : account.import_started_at;
    const busy = new Set(
      [...existing.values()]
        .filter((l) => l.item_id && (l.status === 'active' || l.status === 'draft'))
        .map((l) => l.item_id!),
    );
    const candidates = new MatchIndex(
      (
      await trx
        .selectFrom('item')
        .select(['id', 'sku', 'title', 'brand', 'size', 'price_cents', 'created_at'])
        .where((eb) =>
          eb.or([
            eb('status', 'in', ['active', 'draft']),
            eb(
              'id',
              'in',
              eb
                .selectFrom('item_marketplace as m')
                .innerJoin('job', (j) => j.onRef('job.item_id', '=', 'm.item_id').onRef('job.account_id', '=', 'm.account_id'))
                .select('m.item_id')
                .where('m.account_id', '=', accountId)
                .where('m.post_error', 'is not', null)
                .where('job.status', '=', 'failed')
                .where(MAY_BE_UP),
            ),
          ]),
        )
        .execute()
    )
      .map((i) => ({ ...i, sameImport: busy.has(i.id) }))
      .filter((i) => !i.sameImport || (importingSince && i.created_at >= importingSince)),
    );

    const seen = new Set<string>();
    for (const ext of result.listings) {
      if (seen.has(ext.externalId)) continue;
      seen.add(ext.externalId);
      stats.seen++;

      const prev = existing.get(ext.externalId);
      if (prev) {
        await this.refresh(trx, prev, ext, opts.source, stats);
        // Imported before covers were kept, or its photo had moved.
        if (prev.link_state === 'review' && !prev.cover_stored && photosOf(prev, ext).length) await this.inventory.fetchCover(trx, prev);
        continue;
      }
      // Ended or sold listings we never tracked are history, not inventory.
      if (ext.status !== 'active' && ext.status !== 'draft') continue;

      await this.importNew(trx, accountId, account.marketplace, ext, candidates, busy, stats);
    }

    // An empty page may be a hiccup. That everything is gone takes proof, or a second look that says the same.
    const emptyAgain = result.complete && !result.listings.length && account.import_unconfirmed === 0;
    const sure = (result.confirmed ?? opts.source === 'api') || emptyAgain;
    if (result.complete && sure) {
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

    const now = new Date();
    const atEnd = !opts.partial && result.reachedEnd;
    if (result.scanned !== undefined) stats.seen = result.scanned;
    await trx
      .updateTable('marketplace_account')
      .set({
        updated_at: now,
        import_scanned: Math.max(account.import_scanned, result.scanned ?? 0),
        ...(opts.partial ? {} : { last_import_at: now }),
        ...(opts.partial ? {} : { import_unconfirmed: atEnd && !sure ? (result.scanned ?? result.listings.length) : null }),
        ...(opts.expected === undefined ? {} : { listing_estimate: opts.expected }),
        ...(atEnd && sure ? { import_finished_at: account.import_finished_at ?? now } : {}),
        // Where a sale is a listing that turned "sold", reading every listing was a sales check too.
        ...(atEnd && sure && !opts.unsoldOnly && opts.source === 'worker' ? { sales_checked_until: now } : {}),
      })
      .where('id', '=', accountId)
      .execute();
    if (!opts.partial) await this.recordRun(trx, accountId, opts.jobId ?? null, result.complete, stats);

    if (atEnd && !sure && !account.import_finished_at) {
      const name = this.inventory.marketplaceName(account.marketplace);
      await raiseAlert(trx, {
        kind: 'job_failed',
        message: `The import from ${name} may have missed some listings: it found ${result.scanned ?? result.listings.length}. If there are more, start it again under Marketplaces. If that's all, say so there.`,
        accountId,
        jobId: opts.jobId ?? null,
      });
    }
    if (stats.needsReview > 0) {
      await raiseAlert(trx, {
        kind: 'import_review',
        message: `${account.label}: imported listings look like items you already have. Confirm or create them.`,
        accountId,
      });
    }
    return stats;
  }

  async recordRun(trx: Database, accountId: string, jobId: string | null, complete: boolean, stats: ImportStats): Promise<void> {
    await trx.insertInto('import_run').values({ account_id: accountId, job_id: jobId, complete, stats: json(stats) }).execute();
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
          ...dataOf(ext),
          photoUrls: photosOf(prev, ext),
        }),
        last_seen_at: new Date(),
        // Up again, so a "sold" from here on is a sale.
        ...(ext.status === 'active' ? { taken_down_at: null } : {}),
        // Settled below, from `prev`. A sale after this one is another.
        ...(ext.status === 'sold' ? { told_sale_id: null } : {}),
        updated_at: new Date(),
        ...(ext.quantity !== undefined && ext.status === prev.status ? { quantity: ext.quantity } : {}),
        ...(ext.listedAt ? { listed_at: ext.listedAt } : {}),
        ...(ext.pending === undefined ? {} : { pending: ext.pending }),
        ...(ext.position ? { list_position: ext.position } : {}),
        ...(ext.renewal ? importedRenewal(!!prev.renew_requested_at, ext.renewal) : {}),
      })
      .where('id', '=', prev.id)
      .execute();
    stats.updated++;
    if (ext.status !== prev.status) {
      const news = await this.inventory.applyStatusUpdate(trx, prev, ext.status, source);
      if (ext.status === 'sold' && news) stats.sold++;
      if (ext.status === 'ended') stats.ended++;
    }
  }

  private async importNew(
    trx: Database,
    accountId: string,
    marketplace: string,
    ext: ExternalListing,
    candidates: MatchIndex,
    busy: Set<string>,
    stats: ImportStats,
  ): Promise<void> {
    const base = {
      account_id: accountId,
      marketplace,
      external_id: ext.externalId,
      url: ext.url ?? null,
      status: ext.status,
      pending: ext.pending ?? false,
      title: ext.title,
      price_cents: ext.price?.amountCents ?? null,
      currency: ext.price?.currency ?? null,
      quantity: ext.quantity ?? null,
      sku: ext.sku ?? null,
      data: json(dataOf(ext)),
      list_position: ext.position ?? null,
      listed_at: ext.listedAt ?? null,
      ...(ext.renewal ? renewalColumns(ext.renewal) : {}),
    };

    // OpenVend posted it, but the answer never arrived. Not for a copy someone made of a live listing.
    if (ext.itemId && !busy.has(ext.itemId)) {
      const from = await trx.selectFrom('item').select('id').where('id', '=', ext.itemId).executeTakeFirst();
      if (from) {
        await trx.insertInto('listing').values({ ...base, item_id: from.id, link_state: 'linked' }).execute();
        busy.add(from.id);
        stats.linkedBySku++;
        return;
      }
    }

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
        await this.inventory.fillMissingFromListing(trx, bySku.id, ext, base);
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
      const listing = await trx
        .insertInto('listing')
        .values({ ...base, item_id: null, link_state: 'review', match_candidates: json(decision.candidates) })
        .returning(['id', 'account_id', 'marketplace'])
        .executeTakeFirstOrThrow();
      if (ext.photoUrls.length) await this.inventory.fetchCover(trx, listing);
      stats.needsReview++;
      return;
    }
    if (decision.kind === 'link') {
      await trx.insertInto('listing').values({ ...base, item_id: decision.itemId, link_state: 'linked' }).execute();
      stats.linkedBySku++;
      await postTurnedUp(trx, decision.itemId, accountId);
      await this.inventory.fillMissingFromListing(trx, decision.itemId, ext, base);
      return;
    }
    const item = await this.inventory.createItem(trx, ext, ext.status, base);
    await trx.insertInto('listing').values({ ...base, item_id: item.id, link_state: 'linked' }).execute();
    stats.createdItems++;
    // Later listings in the same import may be the same item cross-posted twice.
    candidates.add({
      id: item.id,
      sku: item.sku,
      title: item.title,
      brand: item.brand,
      size: item.size,
      price_cents: item.price_cents,
      sameImport: true,
    });
  }
}

/** The list shows only the cover, and a small copy of it: once the listing's page was read, keep the photos from there. */
function photosOf(prev: Listing, ext: ExternalListing): string[] {
  const known = (prev.data.photoUrls as string[] | undefined) ?? [];
  const same = () => ext.photoUrls.length === known.length && ext.photoUrls.every((u, i) => photoName(u) === photoName(known[i]!));
  return !ext.photoUrls.length || (prev.details_read_at && (ext.photoUrls.length < known.length || same())) ? known : ext.photoUrls;
}

/** What to keep of a listing as it came. */
function dataOf({ position: _, pending: _pending, ...ext }: ExternalListing): Partial<ExternalListing> {
  return stripUndefined(ext);
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
