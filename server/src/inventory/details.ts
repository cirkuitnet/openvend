import { AdapterError, type ExternalListing, type ListingDetails, type ReadDetailsPayload, type ReadDetailsResult } from '@openvend/contract';
import { sql } from 'kysely';
import { type Database, json } from '../db/index.js';
import type { Account, Job } from '../db/schema.js';
import { detailsEveryMs, detailsToday, pacingOf } from '../jobs/pacing.js';
import type { JobQueue } from '../jobs/queue.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import type { InventoryService } from './service.js';
import { workerCan } from './take-down.js';

/** Give up on a listing after this many tries, at least this far apart. */
export const MAX_TRIES = 3;
const RETRY_MS = 20 * 3600_000;

/** Why a visit was dropped before it began. Not a failure. */
export const NOTHING_TO_READ = 'No details to read right now';

/**
 * The list of a browser marketplace shows only title, price and cover. This opens each listing
 * once, a few per visit, to fill in the rest. Only listings that belong to an item: the photo
 * addresses expire, so those under review are opened once someone has decided.
 */
export class DetailsService {
  constructor(
    private readonly db: Database,
    private readonly queue: JobQueue,
    private readonly registry: MarketplaceRegistry,
    private readonly inventory: InventoryService,
  ) {}

  private wanted(accountId: string, db: Database = this.db) {
    return db
      .selectFrom('listing')
      .where('account_id', '=', accountId)
      .where('link_state', '=', 'linked')
      .where('status', '=', 'active')
      .where('details_read_at', 'is', null)
      .where('details_tries', '<', MAX_TRIES);
  }

  /** How far along it is. Null where the marketplace or the account's worker can't do it. */
  async progress(account: Account): Promise<{ perDay: number; first: Date | null; left: number; read: number; running: boolean } | null> {
    const pacing = pacingOf(this.registry.get(account.marketplace), account);
    if (!pacing || !this.registry.supports(account.marketplace, 'read_details')) return null;
    if (!(await workerCan(this.db, account, 'read_details'))) return null;
    const [first, left, read, running] = await Promise.all([
      this.firstOpened(account.id),
      this.wanted(account.id).select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow(),
      this.db
        .selectFrom('listing')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('account_id', '=', account.id)
        .where('link_state', '=', 'linked')
        .where('status', '=', 'active')
        .where('details_read_at', 'is not', null)
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('job')
        .select('id')
        .where('account_id', '=', account.id)
        .where('type', '=', 'read_details')
        .where('status', '=', 'running')
        .executeTakeFirst(),
    ]);
    return { perDay: pacing.detailsPerDay, first, left: Number(left.n), read: Number(read.n), running: !!running };
  }

  /** Accounts whose listings are being opened one after the other, so what an item still lacks may come. */
  async copying(): Promise<string[]> {
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().execute();
    const out: string[] = [];
    for (const a of accounts) {
      const pacing = pacingOf(this.registry.get(a.marketplace), a);
      if (!pacing?.detailsPerDay || !this.registry.supports(a.marketplace, 'read_details')) continue;
      if (await workerCan(this.db, a, 'read_details')) out.push(a.id);
    }
    return out;
  }

  /** When the account's first listing was opened. */
  private async firstOpened(accountId: string): Promise<Date | null> {
    const row = await this.db
      .selectFrom('listing')
      .select('details_read_at')
      .where('account_id', '=', accountId)
      .where('details_read_at', 'is not', null)
      .orderBy('details_read_at')
      .limit(1)
      .executeTakeFirst();
    return row?.details_read_at ?? null;
  }

  /** The listings to open now, within what is left of the day's limit. */
  private async batch(account: Account, now: Date): Promise<string[]> {
    const pacing = pacingOf(this.registry.get(account.marketplace), account);
    if (!pacing) return [];
    const today = detailsToday(pacing.detailsPerDay, await this.firstOpened(account.id), now);
    const since = new Date(now.getTime() - 24 * 3600_000);
    // Other visits to single listings use up the same allowance. Not the other way round: taking
    // down what sold can't wait.
    const { rows } = await sql<{ n: string }>`
      SELECT (SELECT count(*) FROM listing WHERE account_id = ${account.id} AND details_tried_at > ${since})
        + (SELECT count(*) FROM job WHERE account_id = ${account.id} AND type IN ('delist', 'post_listing')
            AND attempts > 0 AND updated_at > ${since}) AS n
    `.execute(this.db);
    const limit = Math.min(pacing.detailsPerVisit, today - Number(rows[0]!.n));
    if (limit <= 0) return [];
    // New ones first, so that they don't wait for a long backlog. They are at the top of the marketplace's list.
    const listings = await this.wanted(account.id)
      .select('external_id')
      .where((eb) => eb.or([eb('details_tried_at', 'is', null), eb('details_tried_at', '<', new Date(now.getTime() - RETRY_MS))]))
      .orderBy('details_tries')
      // Someone wants these on another marketplace too, which takes the photos and details that only the page has.
      .orderBy(sql`EXISTS (SELECT 1 FROM item_marketplace m WHERE m.item_id = listing.item_id AND m.enabled AND m.account_id <> listing.account_id)`, 'desc')
      .orderBy('list_position', (o) => o.asc().nullsLast())
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(limit)
      .execute();
    return listings.map((l) => l.external_id);
  }

  /** Queue the next visit if its time has come. Not before a first visit has read the list. */
  async visitNext(account: Account, now = new Date()): Promise<boolean> {
    const pacing = pacingOf(this.registry.get(account.marketplace), account);
    if (!pacing?.detailsPerDay || !account.last_import_at || !this.registry.supports(account.marketplace, 'read_details')) return false;
    const today = detailsToday(pacing.detailsPerDay, await this.firstOpened(account.id), now);
    const last = await this.db
      .selectFrom('job')
      .select(['created_at', 'status', 'error'])
      .where('account_id', '=', account.id)
      .where('type', '=', 'read_details')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (last) {
      // When it went wrong, more of the same won't help soon.
      const failed = last.status === 'failed' && last.error?.code === 'error';
      if (now.getTime() - last.created_at.getTime() < (failed ? RETRY_MS : detailsEveryMs({ ...pacing, detailsPerDay: today }))) return false;
    }
    if (!(await this.batch(account, now)).length || !(await workerCan(this.db, account, 'read_details'))) return false;
    const { created } = await this.queue.enqueue({
      type: 'read_details',
      executor: 'worker',
      marketplace: account.marketplace,
      accountId: account.id,
      payload: { accountId: account.id },
      priority: -2,
      maxAttempts: 3,
      dedupeKey: `details:${account.id}`,
    });
    return created;
  }

  /** What to open, picked when the visit starts: a retry goes on where the last try stopped. */
  async payload(account: Account): Promise<ReadDetailsPayload> {
    const externalIds = await this.batch(account, new Date());
    if (!externalIds.length) throw new AdapterError('not_found', NOTHING_TO_READ);
    return { accountId: account.id, externalIds };
  }

  async apply(trx: Database, accountId: string, { details, unread }: ReadDetailsResult): Promise<void> {
    for (const d of details) await this.applyOne(trx, accountId, d);
    if (unread.length) await this.tried(trx, accountId, unread);
  }

  /** The pages couldn't be read: their listings wait a day like any that can't be read. */
  async failed(trx: Database, job: Job): Promise<void> {
    const ids = (job.payload as Partial<ReadDetailsPayload>).externalIds;
    if (job.account_id && ids?.length && job.error?.code === 'error') await this.tried(trx, job.account_id, ids);
  }

  private async tried(trx: Database, accountId: string, externalIds: string[]): Promise<void> {
    await trx
      .updateTable('listing')
      .set((eb) => ({ details_tried_at: new Date(), details_tries: eb('details_tries', '+', 1) }))
      .where('account_id', '=', accountId)
      .where('external_id', 'in', externalIds)
      .where('details_read_at', 'is', null)
      .execute();
  }

  private async applyOne(trx: Database, accountId: string, d: ListingDetails): Promise<void> {
    const listing = await trx
      .selectFrom('listing')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('external_id', '=', d.externalId)
      .forUpdate()
      .executeTakeFirst();
    if (!listing) return;
    const now = new Date();
    const { canMarkSold, categoryId, attributes, externalId: _, ...fields } = this.registry.completeDetails(listing.marketplace, d);
    const extra = Object.fromEntries(Object.entries({ canMarkSold, categoryId, attributes }).filter(([, v]) => v !== undefined));
    const before = listing.data as Partial<ExternalListing>;
    const data: Partial<ExternalListing> = {
      ...before,
      ...fields,
      ...(Object.keys(extra).length ? { extra: { ...before.extra, ...extra } } : {}),
    };
    await trx
      .updateTable('listing')
      .set({
        data: json(data),
        details_read_at: now,
        details_tried_at: now,
        details_tries: listing.details_tries + 1,
        ...(d.listedAt ? { listed_at: d.listedAt } : {}),
        updated_at: now,
      })
      .where('id', '=', listing.id)
      .execute();
    if (!listing.item_id || listing.link_state !== 'linked') return;
    await this.inventory.completePhotos(trx, listing.item_id, before.photoUrls ?? [], d.photoUrls, listing);
    await this.inventory.fillMissingFromListing(trx, listing.item_id, fields, listing);
  }
}
