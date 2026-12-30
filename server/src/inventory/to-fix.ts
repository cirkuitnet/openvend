import type { ListingField, PostingDetails } from '@openvend/contract';
import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import { Remembered } from '../db/remembered.js';
import type { Account, Item } from '../db/schema.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import type { Matches } from './matches.js';
import type { ChoiceState, PostingService } from './posting.js';
import type { RenewService } from './renew.js';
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
  titleMax: number | null;
  message: string | null;
  /** Answering the marketplace's questions settles it. */
  needsDetails: boolean;
  /** The account isn't ready: where to settle that. */
  accountUrl: string | null;
}

/** Items that are meant to go up somewhere and can't until a person does something. */
export class ToFix {
  private readonly found: Remembered<Map<string, Problem[]>>;

  constructor(
    private readonly db: Database,
    private readonly registry: MarketplaceRegistry,
    private readonly posting: PostingService,
    matches: Matches,
    private readonly renew: RenewService,
  ) {
    this.found = new Remembered(db, () => this.look(), matches.compared);
  }

  private async look(): Promise<Map<string, Problem[]>> {
    const accounts = await this.db.selectFrom('marketplace_account').selectAll().orderBy('created_at').execute();
    const found = new Map<string, Problem[]>();
    for (const account of accounts) {
      if (!this.posting.settings(account).listItems || !(await this.posting.canList(account))) continue;
      const [unanswered, failures] = [await this.posting.unanswered(account), await this.posting.failures(account)];
      const unclear = [...failures].filter(([, f]) => f.mayBeUp || f.accountUrl).map(([id]) => id);
      const minSide = this.registry.get(account.marketplace)?.minPhotoSide;
      const { rows } = await sql<{ itemId: string; state: ChoiceState; ownTitle: string | null; details: PostingDetails | null; postError: string | null; hasPhoto: boolean }>`
        SELECT "itemId", state, "ownTitle", details, "postError",
          EXISTS (SELECT 1 FROM photo WHERE item_id = "itemId" AND storage_key IS NOT NULL) AS "hasPhoto"
        FROM (${await this.posting.states(account)}) s
        WHERE state = ANY(${[...Object.keys(NEEDS), 'failed']}::text[]) OR "itemId" = ANY(${[...unanswered.keys(), ...unclear]}::uuid[])
      `.execute(this.db);
      for (const row of rows) {
        const here = { account, details: row.details ?? {}, title: row.ownTitle };
        const add = (kind: FixKind, more: Partial<Problem> = {}) => {
          const problem: Problem = { kind, accounts: [here], field: null, titleMax: null, message: null, needsDetails: false, accountUrl: null, ...more };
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
          for (const field of unanswered.get(row.itemId) ?? []) add('field', { field });
        }
      }
    }
    return found;
  }

  /** Someone changed something, so the next screen has to show it. */
  forget(): void {
    this.found.forget();
  }

  async count(): Promise<number> {
    return (await this.found.get()).size;
  }

  async page(query: ItemQuery, sort: ItemSort | undefined, limit: number, offset: number) {
    const problems = await this.found.get();
    const { items, total } = await matching({ db: this.db, renew: this.renew }, query, [...problems.keys()]);
    const rows: Item[] = await items.selectAll('item').orderBy(itemOrder(sort, query.q)).limit(limit).offset(offset).execute();
    return {
      total,
      failed: [...problems.values()].filter((all) => all.some((p) => p.kind === 'failed')).length,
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

/** One answer settles both. */
function sameProblem(a: Problem, b: Problem): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'photo') return a.message === b.message;
  if (a.kind === 'price' || a.kind === 'description') return true;
  return a.kind === 'field' && a.field!.id === b.field!.id && a.accounts[0]!.account.marketplace === b.accounts[0]!.account.marketplace;
}
