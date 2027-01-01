import type { ListingField, MarketplaceDescriptor, PostListingPayload, PostListingResult, PostingDetails, PriceRules } from '@openvend/contract';
import { type RawBuilder, sql } from 'kysely';
import { type Database, json } from '../db/index.js';
import type { Account, Item, Job } from '../db/schema.js';
import { ASKED_FOR, afterQuiet, pacingOf } from '../jobs/pacing.js';
import { type JobQueue, MAY_BE_UP } from '../jobs/queue.js';
import { type ItemFacts, type MarketplaceRegistry, isAnswered } from '../marketplaces/registry.js';
import { aboutNow, answersNow, apart, saveAnswers, withAnswers } from './answers.js';
import { raiseAlert, resolveAlerts } from './alerts.js';
import { type DetailsService, MAX_TRIES } from './details.js';
import type { Matches } from './matches.js';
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

export const DEFAULT_POSTING: Omit<PostingSettings, 'listItems' | 'autoList'> = {
  markupPercent: 0,
  listFromOthers: false,
  postsPerDay: 10,
  postHours: { from: 9, to: 21 },
};

/**
 * What someone chose for an account. A new one starts with "Only items I pick" on every marketplace:
 * nothing goes up there until a person says so for an item.
 */
export function postingSettings(account: Pick<Account, 'settings'>): PostingSettings {
  const s = account.settings as Partial<PostingSettings>;
  const autoList = s.autoList ?? false;
  return {
    listItems: s.listItems ?? true,
    markupPercent: s.markupPercent ?? DEFAULT_POSTING.markupPercent,
    autoList,
    listFromOthers: autoList && (s.listFromOthers ?? DEFAULT_POSTING.listFromOthers),
    postsPerDay: s.postsPerDay ?? DEFAULT_POSTING.postsPerDay,
    postHours: s.postHours ?? DEFAULT_POSTING.postHours,
  };
}

/** Whether an item someone adds starts out switched on for this account. */
export const onForNewItems = (s: Pick<PostingSettings, 'listItems' | 'autoList'>): boolean => s.listItems && s.autoList;

/** The item's price plus the markup. The app shows the same sum while someone types. */
export function markedUp(cents: number | null, markupPercent: number): number | null {
  return cents === null ? null : Math.round((cents * (100 + markupPercent)) / 100);
}

/** The nearest price a marketplace takes. The app does the same sum. */
/** A text no longer than a marketplace takes, cut after a sentence where there is one in the last part, or else after a word. */
export function cutText(text: string, max: number | undefined): string {
  if (!max || text.length <= max) return text;
  const head = text.slice(0, max);
  const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('.\n'), head.lastIndexOf('\n'));
  if (sentence > max * 0.6) return head.slice(0, sentence + 1).trimEnd();
  const word = head.lastIndexOf(' ');
  return (word > max * 0.6 ? head.slice(0, word) : head).trimEnd();
}

export function fitPrice(cents: number, { wholeUnits, minCents = 0 }: PriceRules = {}): number {
  return Math.max(minCents, wholeUnits ? Math.round(cents / 100) * 100 : cents);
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
  /** The account isn't ready, a listing may or may not be up, or several failed. A person has to look first. */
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
  /** It has none, or only ones that are too small there. */
  'needs_photo',
  /** Longer than the marketplace allows. */
  'needs_title',
  /** The marketplace asks something that only a person can answer, like the condition. See `missing`. */
  'needs_details',
  /** Imported without one, and nobody has looked at it since. */
  'needs_description',
  /** Its description and photos are still to come from the marketplace it was imported from. */
  'copying',
  /** A listing there, or another item, may be this one. Someone has to say so first, or it could go up twice. */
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
  /** For `hours` and `retry`: until when. */
  waitsUntil: Date | null;
}

export interface Choice {
  itemId: string;
  enabled: boolean;
  itemPriceCents: number | null;
  /** Set for this account by a person. */
  ownPriceCents: number | null;
  ownTitle: string | null;
  ownDescription: string | null;
  /** What a person chose. See `withAnswers` for all of it. */
  details: PostingDetails | null;
  answers: PostingDetails | null;
  postError: string | null;
  /** Someone pressed "List now", and it isn't queued yet. */
  askedAt: Date | null;
  state: ChoiceState;
}

/** What a marketplace wants to know about an item, and what the AI would say. */
export interface Question {
  field: ListingField;
  /** Its answer, and how to show it. Null: it has none. */
  suggestion: { value: string; values: string[]; name: string } | null;
}

/** As in "a condition" or "a look at the category". */
const inNeed = ({ field, suggestion }: Question) => (suggestion ? `a look at the ${field.label.toLowerCase()}` : (field.needs ?? field.label));

const ABOUT_THE_ITEM = ['needs_price', 'needs_photo', 'needs_title', 'needs_details', 'needs_description'] as const satisfies ChoiceState[];

/** A post that failed, until someone settles it. */
export interface Failure {
  /** The marketplace turned the item down, so trying again changes nothing until the item does. */
  aboutItem: boolean;
  /** The listing may be there all the same. Only a person can tell, so nothing tries it again. */
  mayBeUp: boolean;
  /** The marketplace asks something that nobody answered yet. */
  needsDetails: boolean;
  /** The account isn't ready: where on the marketplace to settle that. */
  accountUrl: string | null;
}

/** Everything about one item on one account. */
export interface ItemChoice extends Choice, Turn {
  account: Account;
  /** What it costs there. */
  priceCents: number | null;
  /** For `needs_details`: what to ask for, as in "a condition". */
  missing: string[];
  /** For `failed`. */
  mayBeUp: boolean;
  /** For `failed`: answering the marketplace's questions settles it. */
  needsDetails: boolean;
  accountUrl: string | null;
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

interface Which {
  only?: readonly string[];
  asIfOn?: boolean;
  retried?: readonly string[];
  fresh?: boolean;
}

/** Which items go up on which account, at what price, and when. */
export class PostingService {
  constructor(
    private readonly db: Database,
    private readonly queue: JobQueue,
    private readonly registry: MarketplaceRegistry,
    private readonly inventory: InventoryService,
    private readonly details: DetailsService,
    private readonly matches: Matches,
  ) {}

  settings(account: Pick<Account, 'marketplace' | 'settings'>): PostingSettings {
    return postingSettings(account);
  }

  /** What the item costs on an account: its own price there, or the item's price plus the markup, as the marketplace takes it. */
  priceOn(choice: Pick<Choice, 'itemPriceCents' | 'ownPriceCents'>, account: Pick<Account, 'marketplace' | 'settings'>): number | null {
    const cents = choice.ownPriceCents ?? markedUp(choice.itemPriceCents, this.settings(account).markupPercent);
    return cents && fitPrice(cents, this.registry.get(account.marketplace)?.price);
  }

  /** A query for every item with its state on one account. */
  async states(
    account: Pick<Account, 'id' | 'marketplace' | 'settings'>,
    /**
     * `only`: just these items. `asIfOn`: how they would stand if they were all meant for this account.
     * `retried`: as if nothing had failed for these. `fresh`: something goes up because of it, so nothing in it may be a few seconds old.
     */
    { only, asIfOn = false, retried = [], fresh = false }: Which = {},
  ): Promise<RawBuilder<Choice & { chosen: boolean; offered: boolean; created_at: Date }>> {
    const [copying, undecided] = await Promise.all([this.details.copying(), this.matches.samePhoto({ fresh })]);
    const auto = this.settings(account).listFromOthers;
    const { text, minPhotoSide = 0 } = this.registry.get(account.marketplace) ?? {};
    const titleMax = text?.titleMax ?? null;
    const among = (column: string) => (only ? sql`AND ${sql.ref(column)} = ANY(${only}::uuid[])` : sql``);
    const maybeTwice = [...new Set(undecided.filter((u) => u.accountId === null || u.accountId === account.id).map((u) => u.itemId))];
    return sql`
      SELECT i.id AS "itemId", i.created_at, m.item_id IS NOT NULL AS chosen, e.enabled,
        -- Would go up here if someone agreed to list what is live elsewhere.
        NOT e.enabled AND m.item_id IS NULL AND elsewhere.item_id IS NOT NULL AND here.item_id IS NULL
          AND i.status = 'active' AND i.quantity > 0 AS offered,
        i.price_cents AS "itemPriceCents", m.price_cents AS "ownPriceCents", m.title AS "ownTitle", m.description AS "ownDescription", m.details, ${answersNow(account.marketplace, this.registry.hasForm(account.marketplace))} AS answers, m.post_error AS "postError", m.asked_at AS "askedAt",
        CASE
          WHEN here.live THEN 'listed'
          WHEN NOT e.enabled THEN 'off'
          WHEN here.item_id IS NOT NULL THEN 'was_listed'
          WHEN i.status <> 'active' OR i.quantity < 1 THEN 'not_for_sale'
          WHEN review.item_id IS NOT NULL OR i.id = ANY(${maybeTwice}::uuid[]) THEN 'in_review'
          -- Someone who wrote a description doesn't have to wait for the original.
          WHEN pending.item_id IS NOT NULL AND (m.item_id IS NULL OR COALESCE(m.description, i.description) = '') THEN 'copying'
          WHEN m.post_error IS NOT NULL AND NOT i.id = ANY(${retried}::uuid[]) THEN 'failed'
          WHEN COALESCE(m.price_cents, i.price_cents) IS NULL THEN 'needs_price'
          -- The list it was imported from has only a small copy of its cover.
          WHEN photo.item_id IS NULL THEN CASE WHEN pending.item_id IS NOT NULL THEN 'copying' ELSE 'needs_photo' END
          WHEN char_length(COALESCE(m.title, i.title)) > ${titleMax}::integer THEN 'needs_title'
          WHEN (m.item_id IS NULL OR m.needs_description OR (${asIfOn}::boolean AND NOT m.enabled)) AND COALESCE(m.description, i.description) = '' THEN 'needs_description'
          ELSE 'waiting'
        END AS state
      FROM item i
      LEFT JOIN item_marketplace m ON m.item_id = i.id AND m.account_id = ${account.id}
      LEFT JOIN item_answers a ON a.item_id = i.id AND a.marketplace = ${account.marketplace}
      LEFT JOIN (
        SELECT item_id, bool_or(status IN ('active', 'draft', 'unknown')) AS live
        FROM listing WHERE account_id = ${account.id} AND item_id IS NOT NULL ${among('item_id')} GROUP BY item_id
      ) here ON here.item_id = i.id
      LEFT JOIN (
        SELECT DISTINCT item_id FROM listing WHERE account_id <> ${account.id} AND item_id IS NOT NULL AND status = 'active' ${among('item_id')}
      ) elsewhere ON elsewhere.item_id = i.id
      LEFT JOIN (
        SELECT DISTINCT item_id FROM listing
        WHERE account_id = ANY(${copying}::uuid[]) AND link_state = 'linked' AND status = 'active'
          AND details_read_at IS NULL AND details_tries < ${MAX_TRIES} ${among('item_id')}
      ) pending ON pending.item_id = i.id
      LEFT JOIN (
        SELECT DISTINCT (c->>'itemId')::uuid AS item_id
        FROM listing, jsonb_array_elements(match_candidates) c
        WHERE account_id = ${account.id} AND link_state = 'review'
      ) review ON review.item_id = i.id
      LEFT JOIN (
        SELECT item_id FROM photo WHERE storage_key IS NOT NULL AND ${bigEnough(minPhotoSide)} ${among('item_id')}
        UNION
        SELECT item_id FROM job WHERE type = 'fetch_photo' AND status IN ('queued', 'running') ${among('item_id')}
      ) photo ON photo.item_id = i.id
      CROSS JOIN LATERAL (
        SELECT ${asIfOn}::boolean OR COALESCE(m.enabled, ${auto}::boolean AND elsewhere.item_id IS NOT NULL) AS enabled
      ) e
      ${only ? sql`WHERE i.id = ANY(${only}::uuid[])` : sql``}`;
  }

  /** One item on every account, oldest account first. */
  async choices(itemId: string, now = new Date()): Promise<ItemChoice[]> {
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().orderBy('created_at').execute();
    const out = [];
    for (const account of accounts) {
      const choice = await this.choice(itemId, account, now);
      if (choice) out.push(choice);
    }
    return out;
  }

  async choice(itemId: string, account: Account, now = new Date()): Promise<ItemChoice | null> {
    const { rows } = await (await this.states(account, { only: [itemId] })).execute(this.db);
    let choice = rows[0];
    if (!choice) return null;
    const missing = choice.state === 'waiting' ? ((await this.unanswered(account, { only: [itemId] })).get(itemId) ?? []) : [];
    if (missing.length) choice = { ...choice, state: 'needs_details' };
    const failure = choice.state === 'listed' ? undefined : (await this.failures(account)).get(itemId);
    return {
      ...choice,
      ...(await this.turn(account, choice, now)),
      priceCents: this.priceOn(choice, account),
      details: withAnswers(choice.details, choice.answers),
      missing: missing.map(inNeed),
      mayBeUp: failure?.mayBeUp ?? false,
      needsDetails: failure?.needsDetails ?? false,
      accountUrl: failure?.accountUrl ?? null,
      account,
    };
  }

  /** The questions of the marketplace that items in line leave open. The options are those of `states`. */
  async unanswered(
    account: Account,
    which: Which = {},
  ): Promise<Map<string, Question[]>> {
    const open = new Map<string, Question[]>();
    const { rows } = await sql<ItemFacts & { id: string; details: PostingDetails | null; answers: PostingDetails | null; asked: ListingField[] | null }>`
      SELECT i.id, COALESCE(s."ownTitle", i.title) AS title, i.brand, i.size, i.condition, i.category, s.details, s.answers, a.open AS asked
      FROM (${await this.states(account, which)}) s JOIN item i ON i.id = s."itemId"
      LEFT JOIN item_answers a ON a.item_id = i.id AND a.marketplace = ${account.marketplace}
      WHERE s.state = 'waiting'
    `.execute(this.db);
    for (const { id, details, answers, asked, ...item } of rows) {
      const all = withAnswers(details, answers);
      const form = this.registry.prepare(account.marketplace, item, all);
      const questions = form
        ? [...form.unanswered, ...form.toCheck]
        : // Asked when the AI filled in the form. Another category asks something else.
          (details?.categoryId && details.categoryId !== answers?.categoryId ? [] : (asked ?? [])).filter((f) => stillOpen(f, all, item));
      if (questions.length) open.set(id, questions.map((field) => ({ field, suggestion: suggestionFor(field, form?.details ?? all) })));
    }
    return open;
  }

  /** Whether a marketplace's questions alone keep an item back there. */
  async asksAbout(itemId: string, accountId: string): Promise<boolean> {
    const account = await this.db.selectFrom('marketplace_account').selectAll().where('id', '=', accountId).executeTakeFirst();
    return !!account && (await this.unanswered(account, { only: [itemId] })).has(itemId);
  }

  /**
   * The posts that failed on an account and that nobody has settled yet, by item. One that may be up
   * counts whatever happened to the item since: switched off or sold, someone still has to look.
   * `asIfOn`: also those of items that are switched off by now.
   */
  async failures(account: Pick<Account, 'id' | 'marketplace'>, db: Database = this.db, asIfOn = false): Promise<Map<string, Failure>> {
    const { rows } = await sql<{ itemId: string; code: string | null; acted: boolean | null; needsDetails: boolean | null; accountUrl: string | null; wanted: boolean }>`
      SELECT m.item_id AS "itemId", j.code, j.acted, j.needs_details AS "needsDetails", j.account_url AS "accountUrl", m.enabled AND i.status = 'active' AS wanted
      FROM item_marketplace m
      JOIN item i ON i.id = m.item_id
      LEFT JOIN (
        SELECT DISTINCT ON (item_id) item_id, error->>'code' AS code, ${MAY_BE_UP} AS acted, (error->>'needsDetails')::boolean AS needs_details,
          error->>'accountUrl' AS account_url
        FROM job WHERE type = 'post_listing' AND account_id = ${account.id} AND status = 'failed'
        ORDER BY item_id, created_at DESC
      ) j ON j.item_id = m.item_id
      WHERE m.account_id = ${account.id} AND m.post_error IS NOT NULL
        -- It turned up, so there is nothing left to ask, however it was linked.
        AND NOT EXISTS (
          SELECT 1 FROM listing l
          WHERE l.item_id = m.item_id AND l.account_id = m.account_id AND l.status IN ('active', 'draft', 'unknown')
        )
    `.execute(db);
    const d = this.registry.get(account.marketplace);
    return new Map(
      rows.flatMap(({ itemId, code, acted, needsDetails, accountUrl, wanted }): [string, Failure][] => {
        const aboutItem = code === 'unsupported';
        // A worker says when it publishes. An API may have gone through although the answer got lost.
        const mayBeUp = d?.executor === 'server' ? !d.safeToRepost && !aboutItem : (acted ?? false);
        return wanted || mayBeUp || asIfOn ? [[itemId, { aboutItem, mayBeUp, needsDetails: !!needsDetails, accountUrl }]] : [];
      }),
    );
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
    const at = this.askedPostAt(account, now);
    if (at > now) return no('hours', afterQuiet(pacing?.quietHours ?? null, at));
    return no('next');
  }

  /** When something asked for with "List now" may go up. An official API needs no pace; a browser keeps to the hours. */
  private askedPostAt(account: Account, now: Date): Date {
    return this.registry.get(account.marketplace)?.executor === 'server' ? now : nextPostAt(this.settings(account), null, now);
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
    const row = { ...values, needs_description: false, updated_at: new Date() };
    await this.db
      .insertInto('item_marketplace')
      .values({ item_id: itemId, account_id: accountId, ...row })
      .onConflict((oc) => oc.columns(['item_id', 'account_id']).doUpdateSet(row))
      .execute();
  }

  /**
   * Switch many items on or off for an account. Nobody looked at each of them, so those switched on here
   * wait for a description.
   */
  async switchAll(db: Database, itemIds: readonly string[], accountId: string, on: boolean): Promise<void> {
    await sql`
      INSERT INTO item_marketplace (item_id, account_id, enabled, needs_description, updated_at)
      SELECT id, ${accountId}::uuid, ${on}::boolean, ${on}::boolean, now() FROM unnest(${itemIds}::uuid[]) id
      ON CONFLICT (item_id, account_id) DO UPDATE SET enabled = excluded.enabled, updated_at = now(),
        needs_description = excluded.enabled AND (item_marketplace.needs_description OR NOT item_marketplace.enabled)
        ${on ? sql`` : sql`, asked_at = NULL`}
    `.execute(db);
  }

  /** Save what a person chose. */
  async choose(trx: Database, itemId: string, choices: ChoiceInput[], opts: { newItem: boolean }): Promise<void> {
    for (const c of choices) {
      // A form sends the AI's answers back with their marks. Those stay the AI's.
      const { own, ai } = c.details ? apart(c.details) : { own: c.details, ai: null };
      const row = {
        enabled: c.enabled,
        ...(c.priceCents !== undefined ? { price_cents: c.priceCents } : {}),
        ...(c.title !== undefined ? { title: c.title } : {}),
        ...(c.description !== undefined ? { description: c.description } : {}),
        ...(own !== undefined ? { details: own && json(own) } : {}),
        updated_at: new Date(),
        ...(c.enabled ? {} : { asked_at: null }),
      };
      await trx
        .insertInto('item_marketplace')
        .values({ item_id: itemId, account_id: c.accountId, ...row })
        .onConflict((oc) =>
          oc.columns(['item_id', 'account_id']).doUpdateSet({
            ...row,
            // Only switching it off and on says it can do without one: the form sends every choice each time.
            needs_description: sql<boolean>`item_marketplace.needs_description AND item_marketplace.enabled AND excluded.enabled`,
          }),
        )
        .execute();
      if (!ai) continue;
      const account = await trx.selectFrom('marketplace_account').select(['id', 'marketplace']).where('id', '=', c.accountId).executeTakeFirst();
      if (account) await saveAnswers(trx, itemId, account.marketplace, { details: ai, askedAbout: await aboutNow(trx, itemId, account) });
    }
    if (choices.length && !opts.newItem) await this.edited(trx, itemId);
  }

  /**
   * Someone changed the item, so what failed is worth another try. Not where it may be up: another
   * title or price doesn't settle that, only `settle` does.
   */
  async edited(trx: Database, itemId: string): Promise<void> {
    const accounts = await trx
      .selectFrom('marketplace_account as a')
      .innerJoin('item_marketplace as m', 'm.account_id', 'a.id')
      .select(['a.id', 'a.marketplace'])
      .where('m.item_id', '=', itemId)
      .where('m.post_error', 'is not', null)
      .execute();
    for (const account of accounts) {
      const failure = (await this.failures(account, trx)).get(itemId);
      if (!failure?.mayBeUp) await this.forgetFailures([itemId], account.id, trx);
    }
  }

  /** Put failed posts back in line. */
  async forgetFailures(itemIds: readonly string[], accountId: string, db: Database = this.db): Promise<void> {
    if (!itemIds.length) return;
    await db
      .updateTable('item_marketplace')
      .set({ post_error: null, updated_at: new Date() })
      .where('item_id', '=', sql<string>`ANY(${itemIds}::uuid[])`)
      .where('account_id', '=', accountId)
      .execute();
  }

  /**
   * A person looked whether a failed post is up. If not, it goes back in line. If it is, it is left
   * alone here, and an import has to bring the listing in.
   */
  async settle(itemId: string, account: Account, isUp: boolean): Promise<void> {
    if (isUp) await this.mark(itemId, account.id, { enabled: false, asked_at: null });
    await this.forgetFailures([itemId], account.id);
  }

  /** How many items wait for this account and why, and when the next and the last of them go up. */
  async queueOf(account: Account, now = new Date()) {
    const { rows } = await sql<{ state: ChoiceState; n: string; offered: string }>`
      SELECT state, count(*) AS n, count(*) FILTER (WHERE offered) AS offered FROM (${await this.states(account)}) s GROUP BY state
    `.execute(this.db);
    const count = (...states: ChoiceState[]) => rows.reduce((n, r) => (states.includes(r.state) ? n + Number(r.n) : n), 0);
    const unanswered = (await this.unanswered(account)).size;
    const waiting = count('waiting') - unanswered;
    const hold = await this.hold(account);
    const counts = {
      canList: await this.canList(account),
      hold,
      waiting,
      copying: count('copying'),
      incomplete: count(...ABOUT_THE_ITEM) + unanswered,
      fromOthers: rows.reduce((n, r) => n + Number(r.offered), 0),
    };
    if (!waiting || hold !== 'none' || !(await this.ready(account))) return { ...counts, nextAt: null, doneAt: null };
    const s = this.settings(account);
    const { last, today } = await this.posts(account.id, now);
    const nextAt = nextPostAt(s, last, now, today);
    return { ...counts, nextAt, doneAt: new Date(nextAt.getTime() + Math.floor((waiting - 1) / s.postsPerDay) * DAY_MS) };
  }

  /** Why nothing goes up on this account, whatever is in line. */
  async hold(account: Account): Promise<PostingHold> {
    if (!(await this.canList(account))) return 'none';
    if (!this.settings(account).listItems) return 'off';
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
    const { displayName, setup } = this.registry.get(account.marketplace)!;
    await raiseAlert(db, {
      kind: 'posting_setup',
      accountId: account.id,
      message: `${displayName} lists nothing for ${account.label} until ${setup?.until ?? 'its settings are complete.'}`,
    });
  }

  /** Can anything post here? Older workers can't. */
  async canList(account: Account): Promise<boolean> {
    if (!this.registry.supports(account.marketplace, 'post_listing')) return false;
    return this.registry.get(account.marketplace)!.executor === 'server' || workerCan(this.db, account, 'post_listing');
  }

  /** Stop when the account isn't ready, at one that may be up, or at several failures that weren't about the item itself, until someone settles them. */
  private async needsALook(account: Account): Promise<boolean> {
    const failures = [...(await this.failures(account)).values()];
    if (failures.some((f) => f.accountUrl)) return true;
    if (this.registry.get(account.marketplace)?.executor !== 'worker') return false;
    return failures.some((f) => f.mayBeUp) || failures.filter((f) => !f.aboutItem).length >= MAX_FAILURES;
  }

  private async ready(account: Account): Promise<boolean> {
    return account.status === 'connected' && (await this.canList(account)) && (await this.hold(account)) === 'none';
  }

  /**
   * When the account's last post was, and how many there were today. "List now" is outside the pace, so it isn't
   * counted, and neither is an item that an API never got to hear of. A browser opened the form for each, whatever came of it.
   */
  private async posts(accountId: string, now: Date): Promise<{ last: Date | null; today: number }> {
    const { rows } = await sql<{ last: Date | null; today: string }>`
      SELECT max(created_at) AS last, count(*) FILTER (WHERE created_at >= ${startOfDay(now)}) AS today
      FROM job
      WHERE account_id = ${accountId} AND type = 'post_listing' AND status <> 'cancelled' AND priority < ${LIST_NOW}
        AND NOT (status = 'failed' AND (COALESCE(error ? 'accountUrl', false) OR (executor = 'server' AND COALESCE((error->>'needsDetails')::boolean, false))))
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
    const due = nextPostAt(this.settings(account), last, now, today) <= now;
    const askedDue = this.askedPostAt(account, now) <= now;
    if (!due && !askedDue) return false;
    const dedupeKey = `post:${account.id}`;
    // Not left to the key: that would hand the front of the line to the post it belongs to.
    const busy = await this.db.selectFrom('job').select('id').where('dedupe_key', '=', dedupeKey).where('status', 'in', ['queued', 'running']).executeTakeFirst();
    if (busy) return false;
    // "List now" goes first, then what someone chose, then the newest. Imported items wait for their photos.
    // So does the rest while covers from this account are on their way: one may show an item in line.
    const unanswered = [...(await this.unanswered(account, { fresh: true })).keys()];
    const { rows } = await sql<Choice>`
      SELECT * FROM (${await this.states(account, { fresh: true })}) s
      WHERE state = 'waiting' AND "itemId" <> ALL(${unanswered}::uuid[]) ${due ? sql`` : sql`AND "askedAt" IS NOT NULL`} AND NOT EXISTS (
        SELECT 1 FROM job WHERE item_id = "itemId" AND type = 'fetch_photo' AND status IN ('queued', 'running')
      ) AND ("askedAt" IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM job j WHERE j.type = 'fetch_photo' AND j.status IN ('queued', 'running')
          AND NOT EXISTS (SELECT 1 FROM photo WHERE item_id = j.item_id AND storage_key IS NOT NULL)
          AND EXISTS (SELECT 1 FROM listing l WHERE l.account_id = ${account.id} AND (l.id = j.listing_id OR l.item_id = j.item_id))
      ))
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
    const { rows } = await (await this.states(account, { only: [itemId], fresh: true })).execute(this.db);
    const choice = rows[0];
    if (choice?.state !== 'waiting') return null;
    const item = await this.db.selectFrom('item').selectAll().where('id', '=', itemId).executeTakeFirstOrThrow();
    const photos = await this.db
      .selectFrom('photo')
      .select('id')
      .where('item_id', '=', itemId)
      .where('storage_key', 'is not', null)
      .where(bigEnough(this.registry.get(account.marketplace)?.minPhotoSide ?? 0))
      .orderBy('position')
      .execute();
    const listed =
      this.registry.get(account.marketplace)?.executor === 'worker'
        ? await this.db.selectFrom('listing').select(['external_id', 'title']).where('account_id', '=', account.id).execute()
        : null;
    const optional = { sku: item.sku, condition: item.condition, brand: item.brand, size: item.size, category: item.category };
    const title = choice.ownTitle ?? item.title;
    const descriptor = this.registry.get(account.marketplace);
    const own = (account.settings as Record<string, unknown>)[account.marketplace];
    return {
      accountId: account.id,
      itemId,
      title,
      description: cutText(choice.ownDescription ?? item.description, descriptor?.text?.descriptionMax),
      price: { amountCents: this.priceOn(choice, account)!, currency: item.currency.trim() },
      quantity: item.quantity,
      photoIds: photos.map((p) => p.id),
      ...(choice.details || choice.answers ? { details: withAnswers(choice.details, choice.answers) } : {}),
      ...(descriptor?.executor === 'worker' && own && typeof own === 'object' ? { settings: own as Record<string, unknown> } : {}),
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

/** What the item says by now settles it as well. */
function stillOpen(field: ListingField, details: PostingDetails, item: ItemFacts): boolean {
  const own = (field.id === 'Brand' ? item.brand : field.id === 'condition' ? item.condition : /\bsize$/i.test(field.id) ? item.size : null)?.trim().toLowerCase();
  const chosen = field.id in (details.aspects ?? {}) && !details.suggested?.includes(field.id);
  // Where there is a list, it has to be on it.
  if (own && !chosen && (field.options.length ? field.options.some((o) => o.name.toLowerCase() === own) : field.id !== 'condition')) return false;
  return !isAnswered(field, details) || !!details.check?.includes(field.id);
}

/** What the AI says, for someone to agree with. */
function suggestionFor({ id, options }: ListingField, details: PostingDetails): Question['suggestion'] {
  if (!details.check?.includes(id)) return null;
  const value = id === 'category' ? details.categoryId : id === 'condition' ? details.conditionId : details.aspects?.[id]?.[0];
  if (!value) return null;
  const name = id === 'category' ? details.categoryName : id === 'condition' ? undefined : details.aspects![id]!.join(', ');
  return { value, values: id === 'category' || id === 'condition' ? [value] : details.aspects![id]!, name: name ?? options.find((o) => o.id === value)?.name ?? value };
}

/** Photos a marketplace takes. One that couldn't be measured is left for it to judge. */
const bigEnough = (minSide: number) => sql<boolean>`COALESCE(photo.long_side >= ${minSide}::integer, true)`;

const sameTitle = (a: string, b: string) => squash(a) === squash(b);
const squash = (title: string) => title.replace(/\s+/g, ' ').trim().toLowerCase();
