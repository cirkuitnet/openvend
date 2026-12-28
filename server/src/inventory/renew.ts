import { AdapterError, type ListingRenewal, type RenewListingsPayload, type RenewListingsResult, type RenewRules } from '@openvend/contract';
import { type RawBuilder, type SqlBool, sql } from 'kysely';
import type { Database } from '../db/index.js';
import type { Account, Job } from '../db/schema.js';
import { ASKED_FOR, hoursAwake, isQuiet, pacingOf } from '../jobs/pacing.js';
import type { JobQueue } from '../jobs/queue.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import { raiseAlert, resolveAlerts } from './alerts.js';
import { workerCan } from './take-down.js';

const DAY_MS = 24 * 3600_000;
/** After a visit that went wrong, more of the same won't help soon. */
const RETRY_MS = 20 * 3600_000;
/** What someone asked for goes ahead without waiting for its turn in the day, but not all at once. */
const BETWEEN_VISITS_MS = 10 * 60_000;
/** The marketplace picks from these, so there have to be enough. */
const MAX_OTHERS = 5000;

/** Why a visit was dropped before it began. Not a failure. */
export const NOTHING_TO_RENEW = 'Nothing to renew right now';

/** Stored in `marketplace_account.settings`. */
export interface RenewSettings {
  /** Renew listings as soon as they are old enough. Off until someone switches it on. */
  autoRenew?: boolean;
  renewsPerDay?: number;
}

export interface RenewState {
  /** By itself, without being asked for each. */
  automatic: boolean;
  perDay: number;
  /** Listings someone asked for that are still waiting. */
  waiting: number;
}

/**
 * Renewing listings that are up, on marketplaces whose descriptor says how (RenewRules). Some of them
 * because a person asked, the rest by itself where that is switched on. A few per visit, up to the
 * day's limit. What gets renewed is decided when the visit starts.
 */
export class RenewService {
  constructor(
    private readonly db: Database,
    private readonly queue: JobQueue,
    private readonly registry: MarketplaceRegistry,
  ) {}

  /** The account's rules. Null where nothing can renew: the marketplace has no such thing, or the account's worker is too old. */
  async rules(account: Account): Promise<(RenewRules & { automatic: boolean }) | null> {
    const d = this.registry.get(account.marketplace);
    if (!d?.renew || !this.registry.supports(d.id, 'renew_listings')) return null;
    if (d.executor === 'worker' && !(await workerCan(this.db, account, 'renew_listings'))) return null;
    const settings = account.settings as RenewSettings;
    return { ...d.renew, perDay: settings.renewsPerDay ?? d.renew.perDay, automatic: settings.autoRenew === true };
  }

  async state(account: Account): Promise<RenewState | null> {
    const rules = await this.rules(account);
    if (!rules) return null;
    const { n } = await this.up(this.db, account.id)
      .select(sql<number>`count(*)::int`.as('n'))
      .where('listing.renew_requested_at', 'is not', null)
      .executeTakeFirstOrThrow();
    return { automatic: rules.automatic, perDay: rules.perDay, waiting: n };
  }

  /** Listings worth renewing one day: for sale, and staying up. */
  private up(db: Database, accountId: string) {
    return db
      .selectFrom('listing')
      .innerJoin('item', 'item.id', 'listing.item_id')
      .where('listing.account_id', '=', accountId)
      .where('listing.link_state', '=', 'linked')
      .where('listing.status', '=', 'active')
      .where('listing.delist_requested_at', 'is', null)
      .where('item.status', '=', 'active')
      .where(sql<SqlBool>`COALESCE(listing.renewals_left, 1) > 0`);
  }

  /** What a selection could have renewed on an account. `next`: when the first of the others can be. */
  async summary(account: Account, itemIds: string[]): Promise<{ canRenew: boolean; toRenew: number; next: Date | null }> {
    const rules = account.status === 'connected' ? await this.rules(account) : null;
    if (!rules) return { canRenew: false, toRenew: 0, next: null };
    const at = renewableAt(rules);
    const row = await this.up(this.db, account.id)
      .where('item.id', '=', sql<string>`ANY(${itemIds}::uuid[])`)
      .select([sql<number>`(count(*) FILTER (WHERE ${at} <= now()))::int`.as('due'), sql<Date | null>`min(${at}) FILTER (WHERE ${at} > now())`.as('next')])
      .executeTakeFirstOrThrow();
    return { canRenew: true, toRenew: row.due, next: row.next };
  }

  /** Put the listings of these items in line, where they are old enough. */
  async request(itemIds: string[], listingIds?: string[]): Promise<{ listings: number }> {
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().where('status', '=', 'connected').execute();
    let listings = 0;
    for (const account of accounts) {
      const rules = await this.rules(account);
      if (!rules) continue;
      const r = await this.db
        .updateTable('listing')
        // One that waits already keeps its place.
        .set({ renew_requested_at: sql`COALESCE(renew_requested_at, now())`, renew_error: null, updated_at: new Date() })
        .where('id', 'in', this.up(this.db, account.id)
          .where('item.id', '=', sql<string>`ANY(${itemIds}::uuid[])`)
          .where(sql<SqlBool>`${renewableAt(rules)} <= now()`)
          .$if(!!listingIds, (q) => q.where('listing.id', '=', sql<string>`ANY(${listingIds}::uuid[])`))
          .select('listing.id'))
        .executeTakeFirst();
      listings += Number(r.numUpdatedRows);
    }
    return { listings };
  }

  /** Accounts where someone has to ask for it, with what is left of the day's limit. */
  private async byHand() {
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().where('status', '=', 'connected').execute();
    const found = [];
    for (const account of accounts) {
      const rules = await this.rules(account);
      if (!rules || rules.automatic) continue;
      const { used } = await this.db
        .selectFrom('listing')
        .select(sql<number>`count(*)::int`.as('used'))
        .where('account_id', '=', account.id)
        .where((eb) =>
          eb.or([
            eb('renewed_at', '>', sql<Date>`now() - interval '1 day'`),
            // A request on one that has sold since takes no room.
            eb('id', 'in', this.up(this.db, account.id).select('listing.id').where('listing.renew_requested_at', 'is not', null)),
          ]),
        )
        .executeTakeFirstOrThrow();
      const due = this.up(this.db, account.id)
        .select('listing.id')
        .where('listing.renew_requested_at', 'is', null)
        .where(sql<SqlBool>`${renewableAt(rules)} <= now()`)
        .orderBy(renewableAt(rules))
        .orderBy('listing.id')
        .limit(Math.max(0, rules.perDay - used));
      found.push(due);
    }
    return found;
  }

  /** How many listings someone could have renewed today. */
  async countDue(): Promise<number> {
    let n = 0;
    for (const due of await this.byHand()) n += (await due.execute()).length;
    return n;
  }

  /** Put those in line. */
  async requestDue(): Promise<number> {
    let n = 0;
    for (const due of await this.byHand()) {
      const r = await this.db
        .updateTable('listing')
        .set({ renew_requested_at: new Date(), renew_error: null, updated_at: new Date() })
        .where('id', 'in', due)
        .executeTakeFirst();
      n += Number(r.numUpdatedRows);
    }
    return n;
  }

  /** What to renew now, within what is left of the day's limit. Null: nothing. */
  private async batch(account: Account, now: Date): Promise<Omit<RenewListingsPayload, 'accountId'> | null> {
    const rules = await this.rules(account);
    if (!rules) return null;
    const { n } = await this.db
      .selectFrom('listing')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('account_id', '=', account.id)
      .where('renewed_at', '>', new Date(now.getTime() - DAY_MS))
      .executeTakeFirstOrThrow();
    const max = Math.min(rules.perVisit, rules.perDay - n);
    if (max <= 0) return null;
    const due = this.up(this.db, account.id).select('listing.external_id').where(sql<SqlBool>`${renewableAt(rules)} <= ${now}`);
    const wanted = await due
      .where('listing.renew_requested_at', 'is not', null)
      .orderBy('listing.renew_requested_at')
      .orderBy('listing.id')
      .limit(max)
      .execute();
    // Not in the same visit: they would use up what is left of the day before the others are found.
    const quiet = isQuiet(pacingOf(this.registry.get(account.marketplace), account)?.quietHours ?? null, now);
    const others = rules.automatic && !wanted.length && !quiet
      ? await due.where('listing.renew_requested_at', 'is', null).orderBy(renewableAt(rules)).orderBy('listing.id').limit(MAX_OTHERS).execute()
      : [];
    if (!wanted.length && !others.length) return null;
    return { wanted: wanted.map((l) => l.external_id), others: others.map((l) => l.external_id), max };
  }

  /** Queue the next visit if its time has come. */
  async visitNext(account: Account, now = new Date()): Promise<boolean> {
    const d = this.registry.get(account.marketplace);
    if (!d?.renew) return false;
    const batch = await this.batch(account, now);
    if (!batch) return false;
    const last = await this.db
      .selectFrom('job')
      .select(['created_at', 'status', 'error'])
      .where('account_id', '=', account.id)
      .where('type', '=', 'renew_listings')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    // One in line already gets what a person asked for since, and the priority for it.
    if (last && last.status !== 'queued') {
      const { perDay, perVisit } = (await this.rules(account))!;
      const spread = (hoursAwake(pacingOf(d, account)?.quietHours ?? null) * 3600_000) / Math.ceil(perDay / perVisit);
      const failed = last.status === 'failed' && last.error?.message !== NOTHING_TO_RENEW;
      const wait = failed ? RETRY_MS : batch.wanted.length ? BETWEEN_VISITS_MS : spread;
      if (now.getTime() - last.created_at.getTime() < wait) return false;
    }
    const { created } = await this.queue.enqueue({
      type: 'renew_listings',
      executor: d.executor,
      marketplace: account.marketplace,
      accountId: account.id,
      payload: { accountId: account.id },
      priority: batch.wanted.length ? ASKED_FOR : -1,
      maxAttempts: 3,
      dedupeKey: `renew:${account.id}`,
    });
    return created;
  }

  /** Picked when the visit starts: a retry goes on where the last try stopped. */
  async payload(account: Account): Promise<RenewListingsPayload> {
    const batch = await this.batch(account, new Date());
    if (!batch) throw new AdapterError('not_found', NOTHING_TO_RENEW);
    return { accountId: account.id, ...batch };
  }

  /** `offered`: what the visit was sent for, once it is over. */
  async apply(
    trx: Database,
    account: Pick<Account, 'id' | 'marketplace'>,
    { renewed, refused, more }: Pick<RenewListingsResult, 'renewed' | 'refused'> & { more?: boolean },
    offered: Partial<RenewListingsPayload> = {},
  ): Promise<void> {
    const d = this.registry.get(account.marketplace)!;
    const now = new Date();
    for (const { externalId, renewal } of renewed) {
      await trx
        .updateTable('listing')
        .set({
          renewed_at: now,
          ...renewalColumns({ inDays: renewal?.inDays || d.renew?.afterDays || 1, left: renewal?.left }, now),
          renew_requested_at: null,
          renew_error: null,
          renew_retry_at: null,
          updated_at: now,
        })
        .where('account_id', '=', account.id)
        .where('external_id', '=', externalId)
        .execute();
    }
    // Without a limit from the marketplace itself, all that was asked about and not renewed can't be.
    const left = more === false ? [...(offered.wanted ?? []), ...(offered.others ?? [])] : [];
    const not = [...new Set([...refused, ...left])].filter((id) => !renewed.some((r) => r.externalId === id));
    if (not.length) {
      await trx
        .updateTable('listing')
        .set({
          renew_retry_at: new Date(now.getTime() + DAY_MS),
          renew_error: sql<string | null>`CASE WHEN renew_requested_at IS NULL THEN renew_error ELSE ${`Couldn't renew it on ${d.name}.`} END`,
          renew_requested_at: null,
          updated_at: now,
        })
        .where('account_id', '=', account.id)
        .where('external_id', '=', sql<string>`ANY(${not}::text[])`)
        // Not those this visit renewed and reported before.
        .where(sql<SqlBool>`COALESCE(renewable_at <= now(), true)`)
        .execute();
    }
    if (renewed.length) await resolveAlerts(trx, { kinds: ['renew_failed'], accountId: account.id });
  }

  /** A visit went wrong for good. */
  async failed(trx: Database, job: Job, message: string): Promise<void> {
    if (!job.account_id) return;
    const account = await trx.selectFrom('marketplace_account').select('label').where('id', '=', job.account_id).executeTakeFirst();
    await raiseAlert(trx, {
      kind: 'renew_failed',
      message: `${account?.label ?? 'A marketplace account'}: couldn't renew listings. ${message.replace(/\.$/, '')}. OpenVend tries again tomorrow.`,
      accountId: job.account_id,
      jobId: job.id,
    });
  }
}

/** When a listing can be renewed: as the marketplace said, or else going by its age. */
const renewableAt = (rules: RenewRules): RawBuilder<Date> => sql<Date>`GREATEST(listing.renew_retry_at, COALESCE(
  listing.renewable_at,
  COALESCE(listing.renewed_at, listing.listed_at, listing.first_seen_at) + make_interval(days => ${rules.afterDays})
))`;

/** An import says when a listing can be renewed. Someone who waits for that needn't any more if it was done by hand, or never will be. */
export function importedRenewal(waits: boolean, renewal: ListingRenewal) {
  return {
    ...renewalColumns(renewal),
    ...(waits && (renewal.inDays > 0 || renewal.left === 0)
      ? { renew_requested_at: null, renew_error: renewal.left === 0 ? "It can't be renewed again." : null }
      : {}),
  };
}

/** What a marketplace says about renewing a listing, as stored. */
export function renewalColumns({ inDays, left }: { inDays: number; left?: number | undefined }, now = new Date()) {
  return {
    renewable_at: new Date(now.getTime() + inDays * DAY_MS),
    ...(left === undefined ? {} : { renewals_left: left }),
  };
}
