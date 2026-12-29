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
  type PostListingPayload,
  type PostListingResult,
} from '@openvend/contract';
import type { EbayConfig } from '../../config.js';
import type { Database } from '../../db/index.js';
import type { Account } from '../../db/schema.js';
import { type PhotoStore, photoForListing } from '../../inventory/photos.js';
import type { Sealer } from '../../lib/crypto.js';
import type { ServerAdapter } from '../registry.js';
import { EbayCatalog } from './catalog.js';
import { EbayClient, EbayTradingError, escapeXml } from './client.js';
import { ebayPostingSettings, inWords, itemXml, listingUuid, prepareListing } from './listing.js';
import { type OrdersPage, type TradingItem, mapItem, mapListingStatus, mapOrder } from './mapping.js';
import type { EbayCredentials } from './oauth.js';
import { ShippingServices } from './policies.js';

export const ebayDescriptor = {
  id: 'ebay',
  name: 'eBay',
  displayName: 'eBay',
  executor: 'server',
  jobTypes: ['import_listings', 'check_sales', 'delist', 'post_listing'],
  safeToRepost: true,
  // https://www.ebay.com/help/policies/listing-policies/picture-policy?id=4370
  minPhotoSide: 500,
  // Fixed-price listings renew by themselves every month.
  renew: null,
  salesPollMinutes: 10,
  importPollMinutes: 360,
  auth: 'oauth',
  listsByDefault: true,
  listingsUrl: 'https://www.ebay.com/sh/lst/active',
  asks:
    'Category, condition and item specifics like color. If you skip this, OpenVend fills them in from the item ' +
    "and eBay's own suggestions.",
  setup: {
    until:
      'you choose a shipping, a payment and a return policy, and where your items ship from. eBay calls these business policies.',
    hint: 'Choose your policies and ZIP code in the settings first',
  },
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
/** Trading error: a listing with this UUID was made before. */
const SAME_UUID = '488';
const MAX_PHOTOS = 24;
/** eBay zooms up to 1600 pixels, and wants no more than 12 MB. */
const PHOTO_SIDE = 2400;

export interface EbayContext {
  client: EbayClient;
  account: Account;
  currency: string;
}

export interface EbayAdapterDeps {
  config: EbayConfig;
  db: Database;
  sealer: Sealer;
  photos: Pick<PhotoStore, 'read'>;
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
 * - post: Media API for the photos, then Trading `AddFixedPriceItem`. The item's UUID goes along, so
 *   when an answer gets lost and the job runs again, eBay names the listing it already made.
 */
export class EbayAdapter implements ServerAdapter<EbayContext> {
  readonly descriptor = ebayDescriptor;

  /** eBay's categories and what it asks in each. */
  readonly catalog: EbayCatalog;
  readonly shippingServices = new ShippingServices();

  constructor(private readonly deps: EbayAdapterDeps) {
    this.catalog = new EbayCatalog(deps.config, deps.fetch);
  }

  readyToPost(account: Pick<Account, 'settings'>): boolean {
    return ebayPostingSettings(account) !== null;
  }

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

  async postListing(ctx: EbayContext, payload: PostListingPayload): Promise<PostListingResult> {
    const settings = ebayPostingSettings(ctx.account);
    if (!settings) throw new AdapterError('error', 'Choose how to ship, get paid and take returns in the eBay settings first');
    if (payload.price.currency !== ctx.currency) {
      throw new AdapterError('unsupported', `The price is in ${payload.price.currency}, but this eBay site sells in ${ctx.currency}`);
    }
    const { details, missing } = await prepareListing(this.catalog, payload, payload.details ?? {});
    if (missing.length) throw new AdapterError('unsupported', `eBay needs ${inWords(missing)}. Edit the item to add it under eBay details`);

    const photoUrls: string[] = [];
    for (const id of payload.photoIds.slice(0, MAX_PHOTOS)) {
      const file = await this.deps.photos.read(id);
      if (file) photoUrls.push(await ctx.client.uploadPhoto(await photoForListing(file, PHOTO_SIDE)));
    }
    if (!photoUrls.length) throw new AdapterError('unsupported', "The item's photos are gone");

    const xml = itemXml({
      ...payload,
      uuid: listingUuid(payload.accountId, payload.itemId),
      priceCents: payload.price.amountCents,
      currency: payload.price.currency,
      country: this.catalog.country,
      photoUrls,
      details,
      settings,
    });
    let id: string;
    try {
      const res = await ctx.client.trading('AddFixedPriceItem', xml);
      if (!res.ItemID) throw new AdapterError('transient', 'eBay took the listing but gave no number for it');
      id = String(res.ItemID);
    } catch (err) {
      if (!(err instanceof EbayTradingError)) throw err;
      if (!err.errorCodes.includes(SAME_UUID)) {
        if (err.code !== 'error' && err.code !== 'rate_limited') throw err;
        throw new AdapterError(err.code, err.explanation, { ...err.options, cause: err });
      }
      id = await this.madeBefore(ctx, err);
    }
    return { externalId: id, url: ctx.client.viewItemUrl(id), extra: { listingType: 'FixedPriceItem' } };
  }

  /** An earlier try did go through. The listing it made, unless that has ended since. */
  private async madeBefore(ctx: EbayContext, err: EbayTradingError): Promise<string> {
    const earlier = err.response.DuplicateInvocationDetails as { InvocationTrackingID?: string } | undefined;
    const id = /^\d+$/.exec(earlier?.InvocationTrackingID ?? '')?.[0] ?? /\b\d{11,}\b/.exec(err.explanation)?.[0];
    if (!id) throw new AdapterError('transient', 'eBay is still working on an earlier try to list this');
    const item = await this.getItem(ctx, id);
    if (!item || mapListingStatus(item) !== 'active') {
      throw new AdapterError('unsupported', `This item was on eBay before, as listing ${id}, and that has ended. Relist it on eBay; OpenVend finds it with the next import`);
    }
    return id;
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
