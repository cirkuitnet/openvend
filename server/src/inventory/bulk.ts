import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import type { Account } from '../db/schema.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import type { AnswerService } from './answering.js';
import type { ChoiceState, Failure, PostingHold, PostingService } from './posting.js';
import { ItemQuery, matching } from './search.js';
import { type InventoryService, LIVE } from './service.js';
import type { RenewService } from './renew.js';
import { addTags, removeTags } from './tags.js';
import { takesDown } from './take-down.js';

/** Items someone ticked one by one, or everything a search finds minus a few. */
export const ItemSelection = z
  .object({
    ids: z.array(z.uuid()).max(20_000).optional(),
    /** Everything the list shows with these filters, loaded or not. Empty: every item. */
    query: ItemQuery.meta({ id: 'ItemQuery' }).optional(),
    similar: z.boolean().optional().describe('With `query`: the list showed similar spellings, as nothing matched exactly.'),
    /** With `query`: all but these. */
    except: z.array(z.uuid()).max(20_000).optional(),
  })
  .refine((s) => !s.ids !== !s.query, 'Send either ids or a query')
  .meta({ id: 'ItemSelection' });
export type ItemSelection = z.infer<typeof ItemSelection>;

/** What List and Take down would do with a selection on one account. */
export interface AccountSummary {
  account: Account;
  /** It is connected, and something can post there. */
  canList: boolean;
  hold: PostingHold;
  /** Items that List puts in line, or leaves there. */
  toList: number;
  /** Of those: nothing is missing. */
  ready: number;
  /** Of those: they wait under "To fix" until someone settles something. */
  toFix: number;
  /** Of those: someone has to say under Review whether it is up already. */
  toReview: number;
  /** Of those: nobody knows yet, as their text or answers are still to come. */
  unchecked: number;
  alreadyUp: number;
  /** Was live there and ended. OpenVend doesn't put those back. */
  endedBefore: number;
  /** Drafts, sold and archived items. */
  notForSale: number;
  /** A post failed half way, and nobody has looked yet. */
  mayBeUp: number;
  /** Listings that Take down ends. */
  toTakeDown: number;
  /** Listings that OpenVend can't end there by itself. */
  staysUp: number;
  /** Items in line that Take down calls off. */
  inLine: number;
  /** Listings can be renewed there. */
  canRenew: boolean;
  /** Listings that Renew puts in line, or leaves there. */
  toRenew: number;
  /** When the first of the others can be renewed, as far as known. */
  renewNext: Date | null;
}

/** What stands between an item and its listing can change, but it is meant to go up. */
const IN_LINE: readonly ChoiceState[] = [
  'waiting',
  'copying',
  'in_review',
  'needs_price',
  'needs_photo',
  'needs_title',
  'needs_details',
  'needs_description',
  'failed',
];

/** Trying again changes nothing until someone changes the item. The others failed for another reason, and List tries them again. */
const aboutItem = (failure?: Failure) => !!(failure?.aboutItem || failure?.needsDetails);

/** One action on many items, in one request. */
export class BulkService {
  constructor(
    private readonly db: Database,
    private readonly registry: MarketplaceRegistry,
    private readonly inventory: InventoryService,
    private readonly posting: PostingService,
    private readonly renewals: RenewService,
    private readonly answering: Pick<AnswerService, 'answers'>,
  ) {}

  /** The ids of the selected items that still exist. */
  async resolve(selection: ItemSelection): Promise<string[]> {
    const rows = selection.query
      ? await this.found(selection.query, selection.similar ?? false)
      : await this.db
          .selectFrom('item')
          .select('id')
          .where('id', '=', sql<string>`ANY(${selection.ids ?? []}::uuid[])`)
          .execute();
    const except = new Set(selection.except);
    return rows.map((r) => r.id).filter((id) => !except.has(id));
  }

  /**
   * What a search finds, unless it now falls back to similar spellings, or no longer does: then these
   * aren't the items someone saw when they chose all of them.
   */
  private async found(query: ItemQuery, similar: boolean): Promise<{ id: string }[]> {
    const now = await matching({ db: this.db, renew: this.renewals }, query);
    return now.similar === similar ? now.items.select('item.id').execute() : [];
  }

  /** What each account would get or lose, and the tags in use. Changes nothing. */
  async summary(ids: string[], look = true) {
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().orderBy('created_at').execute();
    return {
      items: ids.length,
      accounts: await Promise.all(accounts.map((a) => this.summaryOf(a, ids, look))),
      tags: await this.db
        .selectFrom('item_tag')
        .innerJoin('tag', 'tag.id', 'item_tag.tag_id')
        .select(['tag.name', sql<number>`count(*)::int`.as('items')])
        .where('item_tag.item_id', '=', sql<string>`ANY(${ids}::uuid[])`)
        .groupBy('tag.name')
        .orderBy(sql`lower(tag.name)`)
        .execute(),
    };
  }

  private async summaryOf(account: Account, ids: string[], look: boolean): Promise<AccountSummary> {
    const [targets, called, listings, canEnd, canPost, hold, renewals] = await Promise.all([
      this.targets(account, ids),
      this.inLine(account, ids),
      this.db
        .selectFrom('listing')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('account_id', '=', account.id)
        .where('item_id', '=', sql<string>`ANY(${ids}::uuid[])`)
        .where('link_state', '=', 'linked')
        .where('status', 'in', [...LIVE])
        .where('delist_requested_at', 'is', null)
        .executeTakeFirstOrThrow(),
      takesDown(this.db, this.registry, account, 'manual'),
      this.posting.canList(account),
      this.posting.hold(account),
      this.renewals.summary(account, ids),
    ]);
    const { unchecked, toFix, toReview } = look ? await this.look(account, targets) : { unchecked: 0, toFix: [], toReview: 0 };
    return {
      account,
      canList: canPost && account.status === 'connected',
      hold,
      toList: targets.ids.length,
      ready: targets.ids.length - toFix.length - toReview - unchecked,
      toFix: toFix.length,
      toReview,
      unchecked,
      alreadyUp: targets.count('listed'),
      endedBefore: targets.count('was_listed'),
      notForSale: targets.count('not_for_sale'),
      mayBeUp: targets.mayBeUp,
      toTakeDown: canEnd ? listings.n : 0,
      staysUp: canEnd ? 0 : listings.n,
      inLine: called.length,
      canRenew: renewals.canRenew,
      toRenew: renewals.toRenew,
      renewNext: renewals.next,
    };
  }

  /** The items that can go in line for an account, and why the others can't. */
  private async targets(account: Account, ids: string[]) {
    const { rows } = await sql<{ itemId: string; state: ChoiceState }>`
      SELECT "itemId", state FROM (${await this.posting.states(account, { only: ids, asIfOn: true })}) s
    `.execute(this.db);
    const failures = await this.posting.failures(account, this.db, true);
    const meant = rows.filter((r) => IN_LINE.includes(r.state));
    const free = meant.filter((r) => !failures.get(r.itemId)?.mayBeUp);
    return {
      ids: free.map((r) => r.itemId),
      failed: free.filter((r) => r.state === 'failed' && !aboutItem(failures.get(r.itemId))).map((r) => r.itemId),
      mayBeUp: meant.length - free.length,
      count: (state: ChoiceState) => rows.filter((r) => r.state === state).length,
    };
  }

  /** What keeps items back on an account once List has put them in line there. The rest is ready to go up. */
  private async look(account: Account, { ids, failed }: { ids: string[]; failed: string[] }): Promise<{ unchecked: number; toFix: string[]; toReview: number }> {
    const which = { only: ids, asIfOn: true, retried: failed };
    const [states, questions, answers] = await Promise.all([
      this.posting.states(account, which),
      this.posting.unanswered(account, which),
      this.answering.answers(account.marketplace),
    ]);
    const { rows } = await sql<{ itemId: string; state: ChoiceState; answered: boolean }>`
      SELECT "itemId", state, answers IS NOT NULL AS answered FROM (${states}) s
    `.execute(this.db);
    const toFix: string[] = [];
    let [unchecked, toReview] = [0, 0];
    for (const { itemId, state, answered } of rows) {
      if (state === 'copying') unchecked++;
      else if (state === 'in_review') toReview++;
      else if (state !== 'waiting') toFix.push(itemId);
      // Without a form, its questions are only known once the item has been looked at.
      else if (!answered && (this.registry.hasForm(account.marketplace) ? answers && questions.has(itemId) : true)) unchecked++;
      else if (questions.has(itemId)) toFix.push(itemId);
    }
    return { unchecked, toFix, toReview };
  }

  /** The items that are meant to go up on an account and aren't yet. */
  private async inLine(account: Account, ids: string[]): Promise<string[]> {
    const { rows } = await sql<{ itemId: string; state: ChoiceState }>`
      SELECT "itemId", state FROM (${await this.posting.states(account, { only: ids })}) s
      WHERE state = ANY(${IN_LINE}::text[])
    `.execute(this.db);
    const failures = await this.posting.failures(account);
    return rows.filter((r) => !failures.get(r.itemId)?.mayBeUp).map((r) => r.itemId);
  }

  /**
   * Put items in line on these accounts. They go up at the usual pace, in the usual hours. `toFix`: how many items
   * wait for someone first, on any of them. `listings` are the others.
   */
  async list(ids: string[], accountIds: string[]): Promise<{ listings: number; toFix: number; skipped: number }> {
    const accounts = await this.db
      .selectFrom('marketplace_account')
      .selectAll()
      .where('id', '=', sql<string>`ANY(${accountIds}::uuid[])`)
      .execute();
    const toFix = new Set<string>();
    let [listings, all] = [0, 0];
    for (const account of accounts) {
      if (account.status !== 'connected' || !(await this.posting.canList(account)) || (await this.posting.hold(account)) === 'off') continue;
      const targets = await this.targets(account, ids);
      const waits = (await this.look(account, targets)).toFix;
      for (const id of waits) toFix.add(id);
      await this.posting.switchAll(this.db, targets.ids, account.id, true);
      // Only those: another may fail right now, and then someone has to know.
      await this.posting.forgetFailures(targets.failed, account.id);
      listings += targets.ids.length - waits.length;
      all += targets.ids.length;
    }
    return { listings, toFix: toFix.size, skipped: ids.length * accountIds.length - all };
  }

  /** End the live listings where OpenVend can, and take what is still in line out of it. */
  async takeDown(ids: string[]): Promise<{ listings: number; calledOff: number; skipped: number }> {
    const { accounts } = await this.summary(ids, false);
    const waiting = new Map<string, string[]>();
    for (const { account } of accounts) waiting.set(account.id, await this.inLine(account, ids));
    const listings = await this.db.transaction().execute(async (trx) => {
      for (const [accountId, items] of waiting) await this.posting.switchAll(trx, items, accountId, false);
      return this.inventory.takeDownAll(trx, ids);
    });
    return {
      listings,
      calledOff: [...waiting.values()].reduce((n, items) => n + items.length, 0),
      skipped: accounts.reduce((n, a) => n + a.staysUp, 0),
    };
  }

  /** Put live listings in line to be renewed. They go at the pace of the account. */
  async renew(ids: string[], listingIds?: string[]): Promise<{ listings: number }> {
    return this.renewals.request(ids, listingIds);
  }

  async tag(ids: string[], add: string[], remove: string[]): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await removeTags(trx, ids, remove);
      await addTags(trx, ids, add);
    });
  }
}
