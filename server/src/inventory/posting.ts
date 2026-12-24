import type { MarketplaceDescriptor, PostListingPayload, PostListingResult } from '@openvend/contract';
import { type RawBuilder, sql } from 'kysely';
import { type Database, json } from '../db/index.js';
import type { Account, Item, Job } from '../db/schema.js';
import { afterQuiet } from '../jobs/pacing.js';
import type { JobQueue } from '../jobs/queue.js';
import type { MarketplaceRegistry } from '../marketplaces/registry.js';
import { resolveAlerts } from './alerts.js';
import type { InventoryService } from './service.js';

const DAY_MS = 24 * 3600_000;

/** How an account wants to be used for listing items. Stored in `marketplace_account.settings`. */
export interface PostingSettings {
  /** Added to the item's price, in percent. */
  markupPercent: number;
  /** Is this account switched on for an item someone adds? `last`: as it was for the one before. */
  newItems: 'last' | 'always' | 'never';
  /** Also list items that are live on another account, imported ones above all. */
  listFromOthers: boolean;
  postsPerDay: number;
  /** Hours of the day, server time, to spread the posts over. From = to: around the clock. */
  postHours: { from: number; to: number };
}

export const DEFAULT_POSTING: PostingSettings = {
  markupPercent: 0,
  newItems: 'last',
  listFromOthers: false,
  postsPerDay: 10,
  postHours: { from: 9, to: 21 },
};

export function postingSettings(account: Pick<Account, 'settings'>): PostingSettings {
  const s = account.settings as Partial<PostingSettings>;
  return {
    markupPercent: s.markupPercent ?? DEFAULT_POSTING.markupPercent,
    newItems: s.newItems ?? DEFAULT_POSTING.newItems,
    listFromOthers: s.listFromOthers ?? DEFAULT_POSTING.listFromOthers,
    postsPerDay: s.postsPerDay ?? DEFAULT_POSTING.postsPerDay,
    postHours: s.postHours ?? DEFAULT_POSTING.postHours,
  };
}

/** Whether an item someone adds starts out switched on for this account. */
export function onForNewItems(account: Pick<Account, 'settings' | 'last_choice'>): boolean {
  const { newItems } = postingSettings(account);
  return newItems === 'last' ? (account.last_choice ?? true) : newItems === 'always';
}

/** The item's price on an account. The app shows the same sum while someone types. */
export function markedUp(cents: number | null, markupPercent: number): number | null {
  return cents === null ? null : Math.round((cents * (100 + markupPercent)) / 100);
}

/** The earliest time for the next post, given the last one: evenly spread over the posting hours. */
export function nextPostAt(s: Pick<PostingSettings, 'postsPerDay' | 'postHours'>, last: Date | null, now: Date): Date {
  const { from, to } = s.postHours;
  const hours = (to - from + 24) % 24 || 24;
  const due = last ? last.getTime() + (hours * 3600_000) / s.postsPerDay : 0;
  return afterQuiet({ from: to, to: from }, new Date(Math.max(now.getTime(), due)));
}

export const CHOICE_STATES = [
  /** Not meant for this account. */
  'off',
  /** In line to be posted. */
  'waiting',
  /** Meant for it, but the item is a draft, sold or archived. */
  'not_for_sale',
  'needs_price',
  'needs_photo',
  /** A listing there may be this item. Someone has to say so first, or it could go up twice. */
  'in_review',
  'failed',
  /** Live there now. */
  'listed',
  /** Was live there. OpenVend doesn't put it back by itself. */
  'was_listed',
] as const;
export type ChoiceState = (typeof CHOICE_STATES)[number];

export interface Choice {
  itemId: string;
  enabled: boolean;
  /** Set for this account by a person. */
  ownPriceCents: number | null;
  ownTitle: string | null;
  ownDescription: string | null;
  postError: string | null;
  state: ChoiceState;
}

export interface ChoiceInput {
  accountId: string;
  enabled: boolean;
  priceCents?: number | null | undefined;
  /** Null: the item's own. Left out: as it was. */
  title?: string | null | undefined;
  description?: string | null | undefined;
}

/** Which items go up on which account, at what price, and when. */
export class PostingService {
  constructor(
    private readonly db: Database,
    private readonly queue: JobQueue,
    private readonly registry: MarketplaceRegistry,
    private readonly inventory: InventoryService,
  ) {}

  /** Every item with its state on one account. */
  private states(account: Pick<Account, 'id' | 'settings'>, itemId?: string): RawBuilder<Choice & { chosen: boolean; created_at: Date }> {
    const auto = postingSettings(account).listFromOthers;
    return sql`
      SELECT i.id AS "itemId", i.created_at, m.item_id IS NOT NULL AS chosen, e.enabled,
        m.price_cents AS "ownPriceCents", m.title AS "ownTitle", m.description AS "ownDescription", m.post_error AS "postError",
        CASE
          WHEN here.live THEN 'listed'
          WHEN NOT e.enabled THEN 'off'
          WHEN here.item_id IS NOT NULL THEN 'was_listed'
          WHEN i.status <> 'active' OR i.quantity < 1 THEN 'not_for_sale'
          WHEN review.item_id IS NOT NULL THEN 'in_review'
          WHEN COALESCE(m.price_cents, i.price_cents) IS NULL THEN 'needs_price'
          WHEN photo.item_id IS NULL THEN 'needs_photo'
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
  async choices(itemId: string, db: Database = this.db): Promise<(Choice & { account: Account })[]> {
    const accounts = await db.selectFrom('marketplace_account').selectAll().orderBy('created_at').execute();
    const out = [];
    for (const account of accounts) {
      const { rows } = await this.states(account, itemId).execute(db);
      if (rows[0]) out.push({ ...rows[0], account });
    }
    return out;
  }

  /** Save what a person chose. For an item they are adding, the next one starts out the same. */
  async choose(trx: Database, itemId: string, choices: ChoiceInput[], opts: { newItem: boolean }): Promise<void> {
    for (const c of choices) {
      const row = {
        enabled: c.enabled,
        price_cents: c.priceCents ?? null,
        ...(c.title !== undefined ? { title: c.title } : {}),
        ...(c.description !== undefined ? { description: c.description } : {}),
        post_error: null,
        updated_at: new Date(),
      };
      await trx
        .insertInto('item_marketplace')
        .values({ item_id: itemId, account_id: c.accountId, ...row })
        .onConflict((oc) => oc.columns(['item_id', 'account_id']).doUpdateSet(row))
        .execute();
      if (opts.newItem) {
        await trx.updateTable('marketplace_account').set({ last_choice: c.enabled }).where('id', '=', c.accountId).execute();
      }
      await resolveAlerts(trx, { kinds: ['post_failed'], itemId, accountId: c.accountId });
    }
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

  /** How many items wait for this account, and when the next and the last of them go up. */
  async queueOf(account: Account, now = new Date()) {
    const { rows } = await sql<{ n: string }>`
      SELECT count(*) AS n FROM (${this.states(account)}) s WHERE state = 'waiting'
    `.execute(this.db);
    const waiting = Number(rows[0]!.n);
    if (!waiting || !this.ready(account)) return { waiting, nextAt: null, doneAt: null };
    const s = postingSettings(account);
    const nextAt = nextPostAt(s, await this.lastPost(account.id), now);
    return { waiting, nextAt, doneAt: new Date(nextAt.getTime() + Math.floor((waiting - 1) / s.postsPerDay) * DAY_MS) };
  }

  /**
   * Can items go up on this account now? Not before its first import is done: until then OpenVend
   * doesn't know what is listed there already, and would list it twice.
   */
  private ready(account: Account): boolean {
    return account.status === 'connected' && !!account.import_finished_at && this.registry.supports(account.marketplace, 'post_listing');
  }

  private async lastPost(accountId: string): Promise<Date | null> {
    const row = await this.db
      .selectFrom('job')
      .select((eb) => eb.fn.max('created_at').as('last'))
      .where('account_id', '=', accountId)
      .where('type', '=', 'post_listing')
      .where('status', '!=', 'cancelled')
      .executeTakeFirst();
    return (row?.last as Date | null | undefined) ?? null;
  }

  /** Queue the next post for an account if its time has come. One at a time. */
  async postNext(account: Account, descriptor: MarketplaceDescriptor, now = new Date()): Promise<boolean> {
    if (!this.ready(account)) return false;
    if (nextPostAt(postingSettings(account), await this.lastPost(account.id), now) > now) return false;
    // What someone chose goes first, then the newest. Imported items wait for their photos.
    const { rows } = await sql<Choice>`
      SELECT * FROM (${this.states(account)}) s
      WHERE state = 'waiting' AND NOT EXISTS (
        SELECT 1 FROM job WHERE item_id = "itemId" AND type = 'fetch_photo' AND status IN ('queued', 'running')
      )
      ORDER BY chosen DESC, created_at DESC LIMIT 1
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
      // A second try could put the item up twice: when the answer got lost, a person has to look.
      maxAttempts: 1,
      dedupeKey: `post:${account.id}`,
    });
    return created;
  }

  /** What to post, as the item is now. Null when it shouldn't go up any more. */
  async payload(account: Account, itemId: string): Promise<PostListingPayload | null> {
    const { rows } = await this.states(account, itemId).execute(this.db);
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
    const optional = { sku: item.sku, condition: item.condition, brand: item.brand, size: item.size, category: item.category };
    return {
      accountId: account.id,
      itemId,
      title: choice.ownTitle ?? item.title,
      description: choice.ownDescription ?? item.description,
      price: { amountCents: priceOn(item, choice, account)!, currency: item.currency.trim() },
      quantity: item.quantity,
      photoIds: photos.map((p) => p.id),
      ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v !== null)),
    };
  }

  /** The item is up: track the listing. If the item sold in the meantime, take it down again. */
  async posted(trx: Database, job: Job, result: PostListingResult): Promise<void> {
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

/** What the item costs on an account: its own price there, or the item's price plus the markup. */
export function priceOn(
  item: Pick<Item, 'price_cents'>,
  choice: Pick<Choice, 'ownPriceCents'>,
  account: Pick<Account, 'settings'>,
): number | null {
  return choice.ownPriceCents ?? markedUp(item.price_cents, postingSettings(account).markupPercent);
}
