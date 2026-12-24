import {
  AdapterError,
  type CheckSalesPayload,
  type CheckSalesResultInput,
  type DelistPayload,
  type DelistResult,
  type ExternalListingInput,
  type ExternalSaleInput,
  type ImportListingsPayload,
  type ImportListingsResultInput,
  type MarketplaceDescriptor,
} from '@openvend/contract';
import type { EbayConfig } from '../../config.js';
import type { Database } from '../../db/index.js';
import type { Account } from '../../db/schema.js';
import type { Sealer } from '../../lib/crypto.js';
import type { ServerAdapter } from '../registry.js';
import { EbayClient, EbayTradingError, escapeXml } from './client.js';
import { type OrdersPage, type TradingItem, mapItem, mapListingStatus, mapOrder } from './mapping.js';
import type { EbayCredentials } from './oauth.js';

export const ebayDescriptor = {
  id: 'ebay',
  displayName: 'eBay',
  executor: 'server',
  jobTypes: ['import_listings', 'check_sales', 'delist'],
  salesPollMinutes: 10,
  importPollMinutes: 360,
  auth: 'oauth',
  text: {
    titleMax: 80,
    advice:
      'Buyers search from all over the country and compare. Title: use most of the 80 characters for words people search for, ' +
      'such as brand, model, item, size, color, material and style, without repeating any. Description: complete and factual, ' +
      'with measurements, material and flaws as far as they are given. Short lines are easy to read on a phone.',
  },
} as const satisfies MarketplaceDescriptor;

const PAGE_SIZE = 200;
/** GetMyeBaySelling caps pagination at 125 pages. */
const MAX_PAGES = 125;
/** Trading error: "The auction has already been closed." */
const ALREADY_CLOSED = '1047';

export interface EbayContext {
  client: EbayClient;
  account: Account;
  currency: string;
}

export interface EbayAdapterDeps {
  config: EbayConfig;
  db: Database;
  sealer: Sealer;
  fetch?: typeof fetch;
}

/**
 * eBay through its official APIs:
 * - import: Trading `GetMyeBaySelling` (ActiveList) for every active listing, then `GetItem`
 *   for listings OpenVend hasn't seen, to get photos, description and item specifics.
 *   Trading sees all listings; the Inventory API would only see listings it created.
 * - sales: Fulfillment `getOrders`, filtered by last-modified date (also catches cancellations).
 * - delist: Trading `EndFixedPriceItem` / `EndItem`, after a `GetItem` check so a listing
 *   that already sold on eBay is reported as a double sale instead of silently ended.
 */
export class EbayAdapter implements ServerAdapter<EbayContext> {
  readonly descriptor = ebayDescriptor;

  constructor(private readonly deps: EbayAdapterDeps) {}

  async context(account: Account): Promise<EbayContext> {
    if (!account.credentials) throw new AdapterError('auth_required', 'eBay account has no tokens; connect it');
    const creds = this.deps.sealer.open<EbayCredentials>(account.credentials);
    const client = new EbayClient(
      this.deps.config,
      creds,
      async (next) => {
        await this.deps.db
          .updateTable('marketplace_account')
          .set({ credentials: this.deps.sealer.seal(next), updated_at: new Date() })
          .where('id', '=', account.id)
          .execute();
      },
      this.deps.fetch,
    );
    return { client, account, currency: this.deps.config.currency };
  }

  async importListings(ctx: EbayContext, payload: ImportListingsPayload): Promise<ImportListingsResultInput> {
    const known = new Set(payload.knownExternalIds);
    const listings: ExternalListingInput[] = [];
    let complete = true;
    for (let page = 1; ; page++) {
      const res = await ctx.client.trading(
        'GetMyeBaySelling',
        `<ActiveList><Include>true</Include><Pagination><EntriesPerPage>${PAGE_SIZE}</EntriesPerPage>` +
          `<PageNumber>${page}</PageNumber></Pagination></ActiveList>` +
          `<SoldList><Include>false</Include></SoldList><UnsoldList><Include>false</Include></UnsoldList>` +
          `<ScheduledList><Include>false</Include></ScheduledList>`,
      );
      const active = res.ActiveList as
        | { ItemArray?: { Item?: TradingItem[] }; PaginationResult?: { TotalNumberOfPages?: string } }
        | undefined;
      for (const item of active?.ItemArray?.Item ?? []) {
        const id = item.ItemID;
        if (!id) continue;
        // New to OpenVend: fetch the full item for photos, description and specifics.
        const full = known.has(id) ? item : ((await this.getItem(ctx, id)) ?? item);
        const mapped = mapItem(full, {
          currency: ctx.currency,
          viewItemUrl: (i) => ctx.client.viewItemUrl(i),
          status: 'active',
        });
        if (mapped) listings.push(mapped);
      }
      const pages = Number(active?.PaginationResult?.TotalNumberOfPages ?? 1) || 1;
      if (page >= pages) break;
      if (page >= MAX_PAGES) {
        complete = false;
        break;
      }
    }
    return { listings, complete };
  }

  async checkSales(ctx: EbayContext, payload: CheckSalesPayload): Promise<CheckSalesResultInput> {
    const startedAt = new Date();
    const filter = `lastmodifieddate:[${new Date(payload.since).toISOString()}..]`;
    const sales: ExternalSaleInput[] = [];
    let offset = 0;
    for (;;) {
      const page = await ctx.client.rest<OrdersPage>(
        'GET',
        `/sell/fulfillment/v1/order?filter=${encodeURIComponent(filter)}&limit=${PAGE_SIZE}&offset=${offset}`,
      );
      for (const order of page.orders ?? []) sales.push(...mapOrder(order, ctx.currency));
      offset += page.orders?.length ?? 0;
      if (!page.orders?.length || offset >= (page.total ?? 0)) break;
    }
    return { sales, statusUpdates: [], checkedUntil: startedAt.toISOString() };
  }

  async delist(ctx: EbayContext, payload: DelistPayload): Promise<DelistResult> {
    const item = await this.getItem(ctx, payload.externalId);
    if (!item) return { outcome: 'already_ended', message: 'eBay no longer has this listing' };
    const status = mapListingStatus(item);
    if (status === 'sold') return { outcome: 'sold', message: 'The eBay listing sold before it could be ended' };
    if (status === 'ended') return { outcome: 'already_ended' };

    const listingType = item.ListingType ?? (payload.extra?.listingType as string | undefined);
    const call = listingType === 'FixedPriceItem' || listingType === 'StoresFixedPrice' ? 'EndFixedPriceItem' : 'EndItem';
    try {
      await ctx.client.trading(
        call,
        `<ItemID>${escapeXml(payload.externalId)}</ItemID><EndingReason>NotAvailable</EndingReason>`,
      );
      return { outcome: 'ended' };
    } catch (err) {
      if (err instanceof EbayTradingError && err.errorCodes.includes(ALREADY_CLOSED)) {
        // Closed between our check and the call: sold or ended? Ask once more.
        const after = await this.getItem(ctx, payload.externalId);
        return after && mapListingStatus(after) === 'sold'
          ? { outcome: 'sold', message: 'The eBay listing sold before it could be ended' }
          : { outcome: 'already_ended' };
      }
      throw err;
    }
  }

  /** GetItem with specifics and full description; null when eBay says the item doesn't exist. */
  private async getItem(ctx: EbayContext, itemId: string): Promise<TradingItem | null> {
    try {
      const res = await ctx.client.trading(
        'GetItem',
        `<ItemID>${escapeXml(itemId)}</ItemID><DetailLevel>ReturnAll</DetailLevel>` +
          `<IncludeItemSpecifics>true</IncludeItemSpecifics>`,
      );
      return (res.Item as TradingItem | undefined) ?? null;
    } catch (err) {
      // 17: "This item cannot be accessed because the listing has been deleted..."
      if (err instanceof EbayTradingError && err.errorCodes.includes('17')) return null;
      throw err;
    }
  }

  /** The eBay user id of the token's owner (Trading GetUser), used to label the account. */
  static async whoAmI(client: EbayClient): Promise<string> {
    const res = await client.trading('GetUser', '');
    const user = res.User as { UserID?: string } | undefined;
    if (!user?.UserID) throw new AdapterError('error', 'eBay GetUser returned no user id');
    return user.UserID;
  }
}
