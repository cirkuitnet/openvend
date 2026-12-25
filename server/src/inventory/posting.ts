import type { MarketplaceDescriptor, PostListingPayload, PostListingResult, PostingDetails } from '@openvend/contract';
import { type RawBuilder, sql } from 'kysely';
import { type Database, json } from '../db/index.js';
import type { Account, Item, Job } from '../db/schema.js';
import { ASKED_FOR, afterQuiet, pacingOf } from '../jobs/pacing.js';
import { type JobQueue, MAY_BE_UP } from '../jobs/queue.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import { raiseAlert, resolveAlerts } from './alerts.js';
import { type DetailsService, MAX_TRIES } from './details.js';
import type { InventoryService } from './service.js';
import { workerCan } from './take-down.js';

const DAY_MS = 24 * 3600_000;
/** A browser marketplace that fails this often probably looks different now. Trying on only adds visits. */
const MAX_FAILURES = 3;
/** "List now" goes before everything a schedule queued, but unlike other things people ask for it waits out quiet hours. */
const LIST_NOW = ASKED_FOR - 1;
/** Workers check in at least every 25 seconds. */
const WORKER_GONE_MS = 3 * 60_000;

/** How an account wants to be used for listing items. Stored in `marketplace_account.settings`. */
export interface PostingSettings {
  /** Whether OpenVend puts anything up here. Off until someone switches it on. */
  listItems: boolean;
  /** Added to the item's price, in percent. */
  markupPercent: number;
  /** List items without being asked for each: an item someone adds starts switched on here. */
  autoList: boolean;
  /**
   * With `autoList`: also items that are live on another account, imported ones above all. A person
   * has to agree to that once, as it can be a whole inventory.
   */
  listFromOthers: boolean;
  postsPerDay: number;
  /** Hours of the day, server time, to spread the posts over. From = to: around the clock. */
  postHours: { from: number; to: number };
}

/**
 * Marketplaces that list new items unless someone switches it off. An account still has to be set up
 * first, and items from before it was connected stay off it until a person picks them.
 */
const LISTS_BY_DEFAULT: ReadonlySet<string> = new Set(['ebay']);

export const DEFAULT_POSTING: Omit<PostingSettings, 'listItems' | 'autoList'> = {
  markupPercent: 0,
  listFromOthers: false,
  postsPerDay: 10,
  postHours: { from: 9, to: 21 },
};

export function postingSettings(account: Pick<Account, 'marketplace' | 'settings'>): PostingSettings {
  const s = account.settings as Partial<PostingSettings>;
  const autoList = s.autoList ?? LISTS_BY_DEFAULT.has(account.marketplace);
  return {
    listItems: s.listItems ?? LISTS_BY_DEFAULT.has(account.marketplace),
    markupPercent: s.markupPercent ?? DEFAULT_POSTING.markupPercent,
    autoList,
    listFromOthers: autoList && (s.listFromOthers ?? DEFAULT_POSTING.listFromOthers),
    postsPerDay: s.postsPerDay ?? DEFAULT_POSTING.postsPerDay,
    postHours: s.postHours ?? DEFAULT_POSTING.postHours,
  };
}

/** Whether an item someone adds starts out switched on for this account. */
export function onForNewItems(account: Pick<Account, 'marketplace' | 'settings'>): boolean {
  const { listItems, autoList } = postingSettings(account);
  return listItems && autoList;
}

/** The item's price on an account. The app shows the same sum while someone types. */
export function markedUp(cents: number | null, markupPercent: number): number | null {
  return cents === null ? null : Math.round((cents * (100 + markupPercent)) / 100);
}

/**
 * The earliest time for the next post, given the last one and how many there were today: evenly spread
 * over the posting hours, and never more in a day than allowed. Without `last`: as soon as the day allows.
 */
export function nextPostAt(s: Pick<PostingSettings, 'postsPerDay' | 'postHours'>, last: Date | null, now: Date, today = 0): Date {
  const { from, to } = s.postHours;
  const hours = (to - from + 24) % 24 || 24;
  const spaced = last ? last.getTime() + (hours * 3600_000) / s.postsPerDay : 0;
  const due = today >= s.postsPerDay ? Math.max(spaced, startOfDay(now, 1).getTime()) : spaced;
  return afterQuiet({ from: to, to: from }, new Date(Math.max(now.getTime(), due)));
}

function startOfDay(at: Date, daysLater = 0): Date {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() + daysLater);
  return day;
}

export const POSTING_HOLDS = [
  /** Nothing in the way, or this account can't be posted to at all. */
  'none',
  /** Listing is switched off. */
  'off',
  /** Choices are missing that the marketplace needs, like how to ship. */
  'setup',
  /** Until its first import is done, OpenVend doesn't know what is listed there already. */
  'first_import',
  /** Browser marketplaces: a listing may or may not be up, or several failed. A person has to look first. */
  'check',
] as const;
export type PostingHold = (typeof POSTING_HOLDS)[number];

export const CHOICE_STATES = [
  /** Not meant for this account. */
  'off',
  /** In line to be posted. */
  'waiting',
  /** Meant for it, but the item is a draft, sold or archived. */
  'not_for_sale',
  'needs_price',
  'needs_photo',
  /** Longer than the marketplace allows. */
  'needs_title',
  /** Imported without one, and nobody has looked at it since. */
  'needs_description',
  /** Its description and photos are still to come from the marketplace it was imported from. */
  'copying',
  /** A listing there may be this item. Someone has to say so first, or it could go up twice. */
  'in_review',
  'failed',
  /** Live there now. */
  'listed',
  /** Was live there. OpenVend doesn't put it back by itself. */
  'was_listed',
] as const;
export type ChoiceState = (typeof CHOICE_STATES)[number];

export const WAIT_REASONS = [
  /** Nothing in particular, or it isn't in line. */
  'none',
  // As in POSTING_HOLDS, for the whole account.
  'off',
  'setup',
  'first_import',
  'check',
  /** The account needs a new sign-in, or is paused. */
  'disconnected',
  /** No browser worker has checked in lately. */
  'worker',
  /** Its photos are still downloading. */
  'photos',
  /** Its turn hasn't come. "List now" skips this. */
  'turn',
  /** Asked for, and going up as soon as the account is free. */
  'next',
  /** Asked for outside the posting hours, or it is the account's quiet hours. */
  'hours',
  /** Asked for after the day's last post. */
  'daily_limit',
  /** The last try failed, and it is tried again by itself. */
  'retry',
] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

/** Where an item in line stands. */
export interface Turn {
  /** Whether "List now" would do something. */
  canListNow: boolean;
  /** It is going up right now. */
  posting: boolean;
  waitsFor: WaitReason;
  /** For `hours`, `daily_limit` and `retry`: until when. */
  waitsUntil: Date | null;
}

export interface Choice {
  itemId: string;
  enabled: boolean;
  /** Set for this account by a person. */
  ownPriceCents: number | null;
  ownTitle: string | null;
  ownDescription: string | null;
  details: PostingDetails | null;
  postError: string | null;
  /** Someone pressed "List now", and it isn't queued yet. */
  askedAt: Date | null;
  state: ChoiceState;
}

export interface ChoiceInput {
  accountId: string;
  enabled: boolean;
  priceCents?: number | null | undefined;
  /** Null: the item's own. Left out: as it was. */
  title?: string | null | undefined;
  description?: string | null | undefined;
  details?: PostingDetails | null | undefined;
}

/** Which items go up on which account, at what price, and when. */
export class PostingService {
  constructor(
    private readonly db: Database,
    private readonly queue: JobQueue,
    private readonly registry: MarketplaceRegistry,
    private readonly inventory: InventoryService,
    private readonly details: DetailsService,
  ) {}

  /** Every item with its state on one account. `copying`: see DetailsService. */
  private states(
    account: Pick<Account, 'id' | 'marketplace' | 'settings'>,
    copying: string[],
    itemId?: string,
  ): RawBuilder<Choice & { chosen: boolean; offered: boolean; created_at: Date }> {
    const auto = postingSettings(account).listFromOthers;
    const titleMax = this.registry.get(account.marketplace)?.text?.titleMax ?? null;
    return sql`
      SELECT i.id AS "itemId", i.created_at, m.item_id IS NOT NULL AS chosen, e.enabled,
        -- Would go up here if someone agreed to list what is live elsewhere.
        NOT e.enabled AND m.item_id IS NULL AND elsewhere.item_id IS NOT NULL AND here.item_id IS NULL
          AND i.status = 'active' AND i.quantity > 0 AS offered,
        m.price_cents AS "ownPriceCents", m.title AS "ownTitle", m.description AS "ownDescription", m.details, m.post_error AS "postError", m.asked_at AS "askedAt",
        CASE
          WHEN here.live THEN 'listed'
          WHEN NOT e.enabled THEN 'off'
          WHEN here.item_id IS NOT NULL THEN 'was_listed'
          WHEN i.status <> 'active' OR i.quantity < 1 THEN 'not_for_sale'
          WHEN review.item_id IS NOT NULL THEN 'in_review'
          -- Someone who wrote a description doesn't have to wait for the original.
          WHEN pending.item_id IS NOT NULL AND (m.item_id IS NULL OR COALESCE(m.description, i.description) = '') THEN 'copying'
          WHEN COALESCE(m.price_cents, i.price_cents) IS NULL THEN 'needs_price'
          WHEN photo.item_id IS NULL THEN 'needs_photo'
          WHEN char_length(COALESCE(m.title, i.title)) > ${titleMax}::integer THEN 'needs_title'
          WHEN m.item_id IS NULL AND i.description = '' THEN 'needs_description'
          WHEN m.post_error IS NOT NULL THEN 'failed'
          ELSE 'waiting'
        END AS state
      FROM item i
      LEFT JOIN item_marketplace m ON m.item_id = i.id AND m.account_id = ${account.id}
      LEFT JOIN (
        SELECT item_id, bool_or(status IN ('active', 'draft', 'unknown')) AS live
        FROM listing WHERE account_id = ${account.id} AND item_id IS NOT NULL GROUP BY item_id
      ) here ON here.item_id = i.id
      LEFT JOIN (
        SELECT DISTINCT item_id FROM listing WHERE account_id <> ${account.id} AND item_id IS NOT NULL AND status = 'active'
      ) elsewhere ON elsewhere.item_id = i.id
      LEFT JOIN (
        SELECT DISTINCT item_id FROM listing
        WHERE account_id = ANY(${copying}::uuid[]) AND link_state = 'linked' AND status = 'active'
          AND details_read_at IS NULL AND details_tries < ${MAX_TRIES}
      ) pending ON pending.item_id = i.id
      LEFT JOIN (
        SELECT DISTINCT (c->>'itemId')::uuid AS item_id
        FROM listing, jsonb_array_elements(match_candidates) c
        WHERE account_id = ${account.id} AND link_state = 'review'
      ) review ON review.item_id = i.id
      LEFT JOIN (
        SELECT item_id FROM photo WHERE storage_key IS NOT NULL
        UNION
        SELECT item_id FROM job WHERE type = 'fetch_photo' AND status IN ('queued', 'running')
      ) photo ON photo.item_id = i.id
      CROSS JOIN LATERAL (
        SELECT COALESCE(m.enabled, ${auto}::boolean AND elsewhere.item_id IS NOT NULL) AS enabled
      ) e
      ${itemId ? sql`WHERE i.id = ${itemId}` : sql``}`;
  }

  /** One item on every account, oldest account first. */
  async choices(itemId: string, now = new Date()): Promise<(Choice & Turn & { account: Account })[]> {
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().orderBy('created_at').execute();
    const out = [];
    for (const account of accounts) {
      const choice = await this.choice(itemId, account, now);
      if (choice) out.push(choice);
    }
    return out;
  }

  async choice(itemId: string, account: Account, now = new Date()): Promise<(Choice & Turn & { account: Account }) | null> {
    const { rows } = await this.states(account, await this.details.copying(), itemId).execute(this.db);
    const choice = rows[0];
    return choice ? { ...choice, ...(await this.turn(account, choice, now)), account } : null;
  }

  /** Why an item in line isn't up yet, and whether someone can send it to the front. */
  private async turn(account: Account, choice: Choice, now: Date): Promise<Turn> {
    const no = (waitsFor: WaitReason, waitsUntil: Date | null = null): Turn => ({ canListNow: false, posting: false, waitsFor, waitsUntil });
    if (choice.state === 'off') {
      const item = await this.db.selectFrom('item').select(['status', 'quantity']).where('id', '=', choice.itemId).executeTakeFirst();
      const sellable = item?.status === 'active' && item.quantity > 0;
      return { ...no('none'), canListNow: sellable && (await this.ready(account)) };
    }
    if (choice.state !== 'waiting' || !(await this.canList(account))) return no('none');
    const job = await this.db
      .selectFrom('job')
      .select(['status', 'run_after'])
      .where('type', '=', 'post_listing')
      .where('item_id', '=', choice.itemId)
      .where('account_id', '=', account.id)
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (job?.status === 'running') return { ...no('none'), posting: true };
    if (account.status !== 'connected') return no('disconnected');
    const hold = await this.hold(account);
    if (hold !== 'none') return no(hold);
    const pacing = pacingOf(this.registry.get(account.marketplace), account);
    const awake = afterQuiet(pacing?.quietHours ?? null, now);
    if (job) {
      if (job.run_after > now) return no('retry', job.run_after);
      if (awake > now) return no('hours', awake);
      return no((await this.workerGone(account, now)) ? 'worker' : 'next');
    }
    const photos = await this.db
      .selectFrom('job')
      .select('id')
      .where('type', '=', 'fetch_photo')
      .where('item_id', '=', choice.itemId)
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (!choice.askedAt) return { ...no(photos ? 'photos' : 'turn'), canListNow: true };
    if (photos) return no('photos');
    const { today } = await this.posts(account.id, now);
    const at = this.askedPostAt(account, today, now);
    if (at > now) return no(today >= postingSettings(account).postsPerDay ? 'daily_limit' : 'hours', afterQuiet(pacing?.quietHours ?? null, at));
    return no('next');
  }

  /** When something asked for with "List now" may go up. An official API needs no pace; a browser keeps to the hours and the daily maximum. */
  private askedPostAt(account: Account, today: number, now: Date): Date {
    return this.registry.get(account.marketplace)?.executor === 'server' ? now : nextPostAt(postingSettings(account), null, now, today);
  }

  private async workerGone(account: Account, now: Date): Promise<boolean> {
    if (this.registry.get(account.marketplace)?.executor !== 'worker') return false;
    return !(await workerCan(this.db, account, 'post_listing', new Date(now.getTime() - WORKER_GONE_MS)));
  }

  /**
   * "List now": switch the item on for this account if it wasn't, and send it to the front of the line.
   * Does nothing while something else than its turn holds it up; its `state` and `waitsFor` say what.
   */
  async listNow(itemId: string, account: Account, now = new Date()): Promise<void> {
    const before = await this.choice(itemId, account, now);
    if (!before?.canListNow) return;
    if (before.state === 'off') await this.mark(itemId, account.id, { enabled: true });
    // Switched on, it may turn out to lack something, or to be there already.
    const after = await this.choice(itemId, account, now);
    if (after?.state !== 'waiting') return;
    await this.mark(itemId, account.id, { enabled: true, asked_at: now });
    await this.postNext(account, this.registry.get(account.marketplace)!, now);
  }

  private async mark(itemId: string, accountId: string, values: { enabled: boolean; asked_at?: Date | null }): Promise<void> {
    const row = { ...values, updated_at: new Date() };
    await this.db
      .insertInto('item_marketplace')
      .values({ item_id: itemId, account_id: accountId, ...row })
      .onConflict((oc) => oc.columns(['item_id', 'account_id']).doUpdateSet(row))
      .execute();
  }

  /** Save what a person chose. */
  async choose(trx: Database, itemId: string, choices: ChoiceInput[], opts: { newItem: boolean }): Promise<void> {
    for (const c of choices) {
      const unclear = !opts.newItem && (await this.unclear(trx, itemId, c.accountId));
      const row = {
        enabled: c.enabled,
        price_cents: c.priceCents ?? null,
        ...(c.title !== undefined ? { title: c.title } : {}),
        ...(c.description !== undefined ? { description: c.description } : {}),
        ...(c.details !== undefined ? { details: c.details && json(c.details) } : {}),
        updated_at: new Date(),
        // Another title or price doesn't settle whether it went up. Only "Try again" does.
        ...(unclear ? {} : { post_error: null }),
        ...(c.enabled ? {} : { asked_at: null }),
      };
      await trx
        .insertInto('item_marketplace')
        .values({ item_id: itemId, account_id: c.accountId, ...row })
        .onConflict((oc) => oc.columns(['item_id', 'account_id']).doUpdateSet(row))
        .execute();
      if (!unclear) await resolveAlerts(trx, { kinds: ['post_failed'], itemId, accountId: c.accountId });
    }
  }

  /** Did a worker stop while it was publishing this item, so that it may be up? */
  private async unclear(db: Database, itemId: string, accountId: string): Promise<boolean> {
    const row = await db
      .selectFrom('job')
      .select('id')
      .where('item_id', '=', itemId)
      .where('account_id', '=', accountId)
      .where('status', '=', 'failed')
      .where(MAY_BE_UP)
      .executeTakeFirst();
    return !!row;
  }

  /** A person wants a failed post tried again. */
  async forgetFailure(itemId: string, accountId: string): Promise<void> {
    await this.db
      .updateTable('item_marketplace')
      .set({ post_error: null, updated_at: new Date() })
      .where('item_id', '=', itemId)
      .where('account_id', '=', accountId)
      .execute();
    await resolveAlerts(this.db, { kinds: ['post_failed'], itemId, accountId });
  }

  /** How many items wait for this account and why, and when the next and the last of them go up. */
  async queueOf(account: Account, now = new Date()) {
    const { rows } = await sql<{ state: ChoiceState; n: string; offered: string }>`
      SELECT state, count(*) AS n, count(*) FILTER (WHERE offered) AS offered FROM (${this.states(account, await this.details.copying())}) s GROUP BY state
    `.execute(this.db);
    const count = (...states: ChoiceState[]) => rows.reduce((n, r) => (states.includes(r.state) ? n + Number(r.n) : n), 0);
    const waiting = count('waiting');
    const hold = await this.hold(account);
    const counts = {
      canList: await this.canList(account),
      hold,
      waiting,
      copying: count('copying'),
      incomplete: count('needs_price', 'needs_photo', 'needs_title', 'needs_description'),
      fromOthers: rows.reduce((n, r) => n + Number(r.offered), 0),
    };
    if (!waiting || hold !== 'none' || !(await this.ready(account))) return { ...counts, nextAt: null, doneAt: null };
    const s = postingSettings(account);
    const { last, today } = await this.posts(account.id, now);
    const nextAt = nextPostAt(s, last, now, today);
    return { ...counts, nextAt, doneAt: new Date(nextAt.getTime() + Math.floor((waiting - 1) / s.postsPerDay) * DAY_MS) };
  }

  /** Why nothing goes up on this account, whatever is in line. */
  async hold(account: Account): Promise<PostingHold> {
    if (!(await this.canList(account))) return 'none';
    if (!postingSettings(account).listItems) return 'off';
    if (this.registry.serverAdapter(account.marketplace)?.readyToPost?.(account) === false) return 'setup';
    if (!account.import_finished_at) return 'first_import';
    return (await this.needsALook(account)) ? 'check' : 'none';
  }

  /**
   * Tell people about choices the marketplace needs before anything can go up, or stop doing so once
   * they are made. Called when an account is connected or changed: an alert someone closes stays closed.
   */
  async remindOfSetup(db: Database, account: Account): Promise<void> {
    if ((await this.hold(account)) !== 'setup') return resolveAlerts(db, { kinds: ['posting_setup'], accountId: account.id });
    const name = this.registry.get(account.marketplace)?.displayName ?? account.marketplace;
    await raiseAlert(db, {
      kind: 'posting_setup',
      accountId: account.id,
      message: `${name} lists nothing for ${account.label} until you choose a shipping, a payment and a return policy, and where your items ship from. ${name} calls these business policies.`,
    });
  }

  /** Can anything post here? Older workers can't. */
  async canList(account: Account): Promise<boolean> {
    if (!this.registry.supports(account.marketplace, 'post_listing')) return false;
    return this.registry.get(account.marketplace)!.executor === 'server' || workerCan(this.db, account, 'post_listing');
  }

  /** Stop at one that may be up, or at several failures that weren't about the item itself, until someone closes the alerts. */
  private async needsALook(account: Account): Promise<boolean> {
    if (this.registry.get(account.marketplace)?.executor !== 'worker') return false;
    const { rows } = await sql<{ failed: string; unclear: string }>`
      SELECT count(*) AS failed, count(*) FILTER (WHERE ${MAY_BE_UP}) AS unclear
      FROM job
      WHERE type = 'post_listing' AND account_id = ${account.id} AND status = 'failed' AND error->>'code' <> 'unsupported'
        AND EXISTS (SELECT 1 FROM alert a WHERE a.job_id = job.id AND a.kind = 'post_failed' AND a.resolved_at IS NULL)
    `.execute(this.db);
    return Number(rows[0]!.unclear) > 0 || Number(rows[0]!.failed) >= MAX_FAILURES;
  }

  private async ready(account: Account): Promise<boolean> {
    return account.status === 'connected' && (await this.canList(account)) && (await this.hold(account)) === 'none';
  }

  /** When the account's last post was, and how many there were today. */
  private async posts(accountId: string, now: Date): Promise<{ last: Date | null; today: number }> {
    const { rows } = await sql<{ last: Date | null; today: string }>`
      SELECT max(created_at) AS last, count(*) FILTER (WHERE created_at >= ${startOfDay(now)}) AS today
      FROM job
      WHERE account_id = ${accountId} AND type = 'post_listing' AND status <> 'cancelled'
    `.execute(this.db);
    return { last: rows[0]!.last, today: Number(rows[0]!.today) };
  }

  /** Queue what else someone asked for with "List now", without waiting for the scheduler. */
  async postAsked(accountId: string, now = new Date()): Promise<void> {
    const account = await this.db
      .selectFrom('marketplace_account')
      .selectAll()
      .where('id', '=', accountId)
      .where((eb) =>
        eb.exists(eb.selectFrom('item_marketplace').select('item_id').where('account_id', '=', accountId).where('asked_at', 'is not', null)),
      )
      .executeTakeFirst();
    const descriptor = account && this.registry.get(account.marketplace);
    if (descriptor) await this.postNext(account, descriptor, now);
  }

  /** Queue the next post for an account if its time has come: what someone asked for, or whatever is next. One at a time. */
  async postNext(account: Account, descriptor: MarketplaceDescriptor, now = new Date()): Promise<boolean> {
    if (!(await this.ready(account))) return false;
    const { last, today } = await this.posts(account.id, now);
    const due = nextPostAt(postingSettings(account), last, now, today) <= now;
    const askedDue = this.askedPostAt(account, today, now) <= now;
    if (!due && !askedDue) return false;
    const dedupeKey = `post:${account.id}`;
    // Not left to the key: that would hand the front of the line to the post it belongs to.
    const busy = await this.db.selectFrom('job').select('id').where('dedupe_key', '=', dedupeKey).where('status', 'in', ['queued', 'running']).executeTakeFirst();
    if (busy) return false;
    // "List now" goes first, then what someone chose, then the newest. Imported items wait for their photos.
    const { rows } = await sql<Choice>`
      SELECT * FROM (${this.states(account, await this.details.copying())}) s
      WHERE state = 'waiting' ${due ? sql`` : sql`AND "askedAt" IS NOT NULL`} AND NOT EXISTS (
        SELECT 1 FROM job WHERE item_id = "itemId" AND type = 'fetch_photo' AND status IN ('queued', 'running')
      )
      ORDER BY "askedAt" NULLS LAST, chosen DESC, created_at DESC LIMIT 1
    `.execute(this.db);
    const next = rows[0];
    if (!next) return false;
    const { created } = await this.queue.enqueue({
      type: 'post_listing',
      executor: descriptor.executor,
      marketplace: account.marketplace,
      accountId: account.id,
      itemId: next.itemId,
      payload: { accountId: account.id, itemId: next.itemId },
      // Elsewhere a second try could put the item up twice: when the answer got lost, a person has to look.
      // A worker says when it publishes, and nothing is tried again after that (see mayBeUp).
      maxAttempts: descriptor.safeToRepost ? 5 : descriptor.executor === 'worker' ? 3 : 1,
      ...(next.askedAt ? { priority: LIST_NOW } : {}),
      dedupeKey,
    });
    if (created && next.askedAt) await this.mark(next.itemId, account.id, { enabled: true, asked_at: null });
    return created;
  }

  /** What to post, as the item is now. Null when it shouldn't go up any more. */
  async payload(account: Account, itemId: string): Promise<PostListingPayload | null> {
    // Switched off while this was in line. Someone may ask for one again while others still need a look.
    const hold = await this.hold(account);
    if (!(await this.canList(account)) || (hold !== 'none' && hold !== 'check')) return null;
    const { rows } = await this.states(account, await this.details.copying(), itemId).execute(this.db);
    const choice = rows[0];
    if (choice?.state !== 'waiting') return null;
    const item = await this.db.selectFrom('item').selectAll().where('id', '=', itemId).executeTakeFirstOrThrow();
    const photos = await this.db
      .selectFrom('photo')
      .select('id')
      .where('item_id', '=', itemId)
      .where('storage_key', 'is not', null)
      .orderBy('position')
      .execute();
    const listed =
      this.registry.get(account.marketplace)?.executor === 'worker'
        ? await this.db.selectFrom('listing').select(['external_id', 'title']).where('account_id', '=', account.id).execute()
        : null;
    const optional = { sku: item.sku, condition: item.condition, brand: item.brand, size: item.size, category: item.category };
    const title = choice.ownTitle ?? item.title;
    return {
      accountId: account.id,
      itemId,
      title,
      description: choice.ownDescription ?? item.description,
      price: { amountCents: priceOn(item, choice, account)!, currency: item.currency.trim() },
      quantity: item.quantity,
      photoIds: photos.map((p) => p.id),
      ...(choice.details ? { details: choice.details } : {}),
      ...(listed ? { knownExternalIds: listed.filter((l) => sameTitle(l.title, title)).map((l) => l.external_id) } : {}),
      ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== null)),
    };
  }

  /** The item is up: track the listing. If the item sold in the meantime, take it down again. */
  async posted(trx: Database, job: Job, result: PostListingResult): Promise<void> {
    await resolveAlerts(trx, { kinds: ['post_limit'], accountId: job.account_id! });
    // The item may have been deleted meanwhile. The next import finds the listing.
    if (!job.item_id) return;
    const item = await trx.selectFrom('item').selectAll().where('id', '=', job.item_id).forUpdate().executeTakeFirst();
    if (!item) return;
    const sent = job.payload as unknown as PostListingPayload;
    const link = { item_id: item.id, link_state: 'linked' as const, match_candidates: json([]) };
    const listing = await trx
      .insertInto('listing')
      .values({
        ...link,
        account_id: job.account_id!,
        marketplace: job.marketplace!,
        external_id: result.externalId,
        url: result.url ?? null,
        status: 'active',
        title: sent.title,
        price_cents: sent.price.amountCents,
        currency: sent.price.currency,
        quantity: sent.quantity,
        sku: sent.sku ?? null,
        data: json(result.extra ? { extra: result.extra } : {}),
        listed_at: new Date(),
        // Nothing to copy: it has the item's own description and photos.
        ...(job.executor === 'worker' ? { details_read_at: new Date() } : {}),
      })
      // An import can see the listing before we do.
      .onConflict((oc) => oc.columns(['account_id', 'external_id']).doUpdateSet({ ...link, updated_at: new Date() }))
      .returning('id')
      .executeTakeFirstOrThrow();
    if (item.status !== 'active' || item.quantity < 1) {
      await this.inventory.requestDelists(trx, item, {
        reason: item.status === 'archived' ? 'item_archived' : 'sold_elsewhere',
        listingIds: [listing.id],
      });
    }
  }

  /** Posting failed: leave the item alone until someone has had a look. */
  async failed(trx: Database, job: Job, message: string): Promise<void> {
    if (!job.item_id || !job.account_id) return;
    const row = { post_error: message.slice(0, 500), updated_at: new Date() };
    await trx
      .insertInto('item_marketplace')
      .values({ item_id: job.item_id, account_id: job.account_id, enabled: true, ...row })
      .onConflict((oc) => oc.columns(['item_id', 'account_id']).doUpdateSet(row))
      .execute();
  }
}

/** Facebook drops the point from "12.50" and asks for $1,250. */
const NO_CENTS: ReadonlySet<string> = new Set(['facebook']);

/** What the item costs on an account: its own price there, or the item's price plus the markup, in whole dollars where it has to be. */
export function priceOn(
  item: Pick<Item, 'price_cents'>,
  choice: Pick<Choice, 'ownPriceCents'>,
  account: Pick<Account, 'marketplace' | 'settings'>,
): number | null {
  const cents = choice.ownPriceCents ?? markedUp(item.price_cents, postingSettings(account).markupPercent);
  if (!cents || !NO_CENTS.has(account.marketplace)) return cents;
  return Math.max(100, Math.round(cents / 100) * 100);
}

const sameTitle = (a: string, b: string) => squash(a) === squash(b);
const squash = (title: string) => title.replace(/\s+/g, ' ').trim().toLowerCase();
