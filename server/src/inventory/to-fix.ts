import type { ListingField, PostingDetails } from '@openvend/contract';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { Remembered } from '../db/remembered.js';
import type { Account, Item } from '../db/schema.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import type { Matches } from './matches.js';
import { withAnswers } from './answers.js';
import type { ChoiceState, PostingService, Question } from './posting.js';
import type { RenewService } from './renew.js';
import { ConflictError } from './service.js';
import { type ItemQuery, type ItemSort, itemOrder, matching } from './search.js';

export const FIX_KINDS = [
  'photo',
  'price',
  /** Too long. */
  'title',
  'description',
  /** Something the marketplace asks, see `field`. */
  'field',
  /** The marketplace turned the item down, see `message`. */
  'item',
  /** Something else went wrong, see `message`. Trying again may be enough. */
  'failed',
  /** It failed so late that the listing may be there. */
  'may_be_up',
] as const;
export type FixKind = (typeof FIX_KINDS)[number];

const NEEDS: Partial<Record<ChoiceState, FixKind>> = {
  needs_photo: 'photo',
  needs_price: 'price',
  needs_title: 'title',
  needs_description: 'description',
};

export interface Problem {
  kind: FixKind;
  /** Where. One missing photo can hold an item up on several accounts. */
  accounts: { account: Account; details: PostingDetails; title: string | null }[];
  field: ListingField | null;
  /** What the AI would answer. */
  suggestion: Question['suggestion'];
  /** When the AI last answered here. */
  answeredAt: Date | null;
  titleMax: number | null;
  message: string | null;
  /** Answering the marketplace's questions settles it. */
  needsDetails: boolean;
  /** The account isn't ready: where to settle that. */
  accountUrl: string | null;
}

/** Items that are meant to go up somewhere and can't until a person does something. */
export class ToFix {
  private readonly found: Remembered<{ at: Date; problems: Map<string, Problem[]> }>;

  constructor(
    private readonly db: Database,
    private readonly registry: MarketplaceRegistry,
    private readonly posting: PostingService,
    matches: Matches,
    private readonly renew: RenewService,
  ) {
    this.found = new Remembered(db, () => this.look(), matches.compared);
  }

  private async look(): Promise<{ at: Date; problems: Map<string, Problem[]> }> {
    const at = new Date();
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().orderBy('created_at').execute();
    const found = new Map<string, Problem[]>();
    for (const account of accounts) {
      if (!this.posting.settings(account).listItems || !(await this.posting.canList(account))) continue;
      const [unanswered, failures] = [await this.posting.unanswered(account), await this.posting.failures(account)];
      const unclear = [...failures].filter(([, f]) => f.mayBeUp || f.accountUrl).map(([id]) => id);
      const minSide = this.registry.get(account.marketplace)?.minPhotoSide;
      const { rows } = await sql<{ itemId: string; state: ChoiceState; ownTitle: string | null; details: PostingDetails | null; answers: PostingDetails | null; answeredAt: Date | null; postError: string | null; hasPhoto: boolean }>`
        SELECT "itemId", state, "ownTitle", details, answers, "postError", (SELECT updated_at FROM item_answers a WHERE a.item_id = "itemId" AND a.marketplace = ${account.marketplace}) AS "answeredAt",
          EXISTS (SELECT 1 FROM photo WHERE item_id = "itemId" AND storage_key IS NOT NULL) AS "hasPhoto"
        FROM (${await this.posting.states(account)}) s
        WHERE state = ANY(${[...Object.keys(NEEDS), 'failed']}::text[]) OR "itemId" = ANY(${[...unanswered.keys(), ...unclear]}::uuid[])
      `.execute(this.db);
      for (const row of rows) {
        const here = { account, details: withAnswers(row.details, row.answers), title: row.ownTitle };
        const add = (kind: FixKind, more: Partial<Problem> = {}) => {
          const problem: Problem = { kind, accounts: [here], field: null, suggestion: null, answeredAt: row.answeredAt, titleMax: null, message: null, needsDetails: false, accountUrl: null, ...more };
          const known = found.get(row.itemId);
          const same = known?.find((p) => sameProblem(p, problem));
          if (same) same.accounts.push(here);
          else if (known) known.push(problem);
          else found.set(row.itemId, [problem]);
        };
        const need = NEEDS[row.state];
        const failure = failures.get(row.itemId);
        if (row.state === 'listed') continue;
        if (failure?.mayBeUp) {
          add('may_be_up', { message: row.postError });
        } else if (failure?.accountUrl) {
          // Everything else waits for this, whatever state the item is in by now.
          add('failed', { message: row.postError, accountUrl: failure.accountUrl });
        } else if (need) {
          add(need, {
            titleMax: this.registry.get(account.marketplace)?.text?.titleMax ?? null,
            message: need === 'photo' && row.hasPhoto ? `The photos are too small. One side needs ${minSide} pixels or more` : null,
          });
        } else if (row.state === 'failed') {
          add(failure?.aboutItem || failure?.needsDetails ? 'item' : 'failed', { message: row.postError, needsDetails: failure?.needsDetails ?? false });
        } else {
          for (const { field, suggestion } of unanswered.get(row.itemId) ?? []) add('field', { field, suggestion });
        }
      }
    }
    return { at, problems: found };
  }

  /** Someone changed something, so the next screen has to show it. */
  forget(): void {
    this.found.forget();
  }

  async count(): Promise<number> {
    return (await this.found.get()).problems.size;
  }

  /** What is open, the most frequent first. */
  async groups(query: ItemQuery): Promise<{ key: string; problem: Problem; items: number }[]> {
    const { problems } = await this.found.get();
    const { items } = await matching({ db: this.db, renew: this.renew }, query, [...problems.keys()]);
    const ids = (await items.select('item.id').execute()).map((r) => r.id);
    const groups = new Map<string, { key: string; problem: Problem; items: number }>();
    for (const id of ids) {
      const all = problems.get(id)!;
      for (const [key, problem] of new Map(all.map((p) => [groupOf(p), p]))) {
        const known = groups.get(key);
        if (known) known.items++;
        else groups.set(key, { key, problem, items: 1 });
      }
    }
    return [...groups.values()].sort((a, b) => b.items - a.items || a.key.localeCompare(b.key));
  }

  /**
   * Answer one question for many items: with `value`, or else each with what the AI suggests for it. Only as
   * someone saw it: what the AI answered after `shownAt` is left for another look. Returns how many it settled.
   */
  async answer(group: string, ids: string[], shownAt: Date, value?: string, called?: string): Promise<number> {
    this.forget();
    const { problems } = await this.found.get();
    if (value !== undefined) {
      // Each item came with its own ideas, so the answer may be one that only another item had.
      const asked = [...problems.values()].flat().filter((p) => p.kind === 'field' && groupOf(p) === group);
      called ??= asked.flatMap((p) => p.field!.options).find((o) => o.id === value)?.name;
      if (!called && asked[0]?.field!.id === 'category') throw new ConflictError('Choose a category from the list');
    }
    let settled = 0;
    for (const id of new Set(ids)) {
      const questions = (problems.get(id) ?? []).filter(
        (p) => p.kind === 'field' && groupOf(p) === group && (!p.answeredAt || p.answeredAt <= shownAt) && (value !== undefined || p.suggestion),
      );
      if (!questions.length) continue;
      await this.db.transaction().execute(async (trx) => {
        for (const p of questions) await this.settle(trx, id, p, value, called);
      });
      settled++;
    }
    return settled;
  }

  private async settle(trx: Database, itemId: string, p: Problem, value?: string, called?: string): Promise<void> {
    const field = p.field!;
    const values = value === undefined ? p.suggestion!.values : [value];
    const name = field.options.find((o) => o.id === values[0])?.name ?? (value === undefined ? p.suggestion!.name : (called ?? values[0]!));
    const own = ofItem(p);
    // The item says it from now on, for every marketplace. What it says already stays.
    const item = own && (await trx.selectFrom('item').select(['brand', 'size']).where('id', '=', itemId).executeTakeFirst());
    const toItem = !!item && !item[own!]?.trim();
    if (toItem) await trx.updateTable('item').set({ [own!]: values[0]!, updated_at: new Date() }).where('id', '=', itemId).execute();
    for (const { account } of p.accounts) {
      // As it is now: another question of the same item may have been answered a moment ago.
      const row = await trx.selectFrom('item_marketplace').select('details').where('item_id', '=', itemId).where('account_id', '=', account.id).executeTakeFirst();
      const chosen = row?.details ?? {};
      if (toItem && !field.options.length && !(field.id in (chosen.aspects ?? {}))) continue;
      await this.posting.choose(trx, itemId, [{ accountId: account.id, enabled: true, details: withAnswer(chosen, field.id, values, name) }], { newItem: false });
    }
    if (toItem) await this.posting.edited(trx, itemId);
  }

  async page(query: ItemQuery, sort: ItemSort | undefined, limit: number, offset: number, group?: string) {
    const { at, problems: found } = await this.found.get();
    const problems = group ? new Map([...found].filter(([, all]) => all.some((p) => groupOf(p) === group))) : found;
    const { items, total } = await matching({ db: this.db, renew: this.renew }, query, [...problems.keys()]);
    const rows: Item[] = await items.selectAll('item').orderBy(itemOrder(sort, query.q)).limit(limit).offset(offset).execute();
    return {
      total,
      at,
      failed: [...found.values()].filter((all) => all.some((p) => p.kind === 'failed')).length,
      items: rows.map((item) => ({ item, problems: problems.get(item.id)! })),
    };
  }

  /** Put everything back in line that failed for no fault of the item, except what may be up. */
  async retry(): Promise<number> {
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().execute();
    const again = new Set<string>();
    for (const account of accounts) {
      const failures = [...(await this.posting.failures(account))];
      const items = failures.filter(([, f]) => !f.aboutItem && !f.mayBeUp).map(([id]) => id);
      await this.posting.forgetFailures(items, account.id);
      for (const id of items) again.add(id);
    }
    return again.size;
  }
}

/** A brand or size belongs to the item, unless a marketplace has its own list of them. */
const ofItem = (p: Problem): 'brand' | 'size' | null =>
  p.kind !== 'field' ? null : p.field!.id === 'Brand' ? 'brand' : p.field!.id === 'Size' ? 'size' : null;

/** Problems that can be settled together: the same question, or the same answer to look at. */
export function groupOf(p: Problem): string {
  if (p.kind !== 'field') return p.kind;
  const own = p.field!.options.length ? null : ofItem(p);
  const where = own ?? `${p.accounts[0]!.account.marketplace}:${p.field!.id}`;
  if (!p.suggestion) return `field:${where}`;
  // Brands differ from item to item. Of a category there are many of the same.
  return p.field!.id === 'category' ? `check:${where}:${p.suggestion.value}` : `check:${where}`;
}

/** What a person chose, with one answer more. */
function withAnswer(own: PostingDetails, field: string, values: string[], name: string): PostingDetails {
  if (field === 'category') return { ...own, categoryId: values[0]!, categoryName: name };
  if (field === 'condition') return { ...own, conditionId: values[0]! };
  return { ...own, aspects: { ...own.aspects, [field]: values } };
}

/** One answer settles both. */
function sameProblem(a: Problem, b: Problem): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'photo') return a.message === b.message;
  if (a.kind === 'price' || a.kind === 'description') return true;
  return a.kind === 'field' && a.field!.id === b.field!.id && a.accounts[0]!.account.marketplace === b.accounts[0]!.account.marketplace;
}
