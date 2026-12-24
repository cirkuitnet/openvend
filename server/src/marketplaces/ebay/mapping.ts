import type { ExternalListingInput, ExternalSaleInput, ListingStatus, Money } from '@openvend/contract';

/** Decimal string ("12.5", "12.50", "1200") to integer cents without float rounding. */
export function toCents(value: string | number | undefined | null): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const s = String(value).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return undefined;
  const frac = (m[2] ?? '').padEnd(2, '0');
  const cents = Number(m[1]) * 100 + Number(frac.slice(0, 2));
  // Round half up on a third decimal, which eBay doesn't send for USD but other APIs might.
  return frac.length > 2 && Number(frac[2]) >= 5 ? cents + 1 : cents;
}

type Amount = { '#text'?: string; '@_currencyID'?: string } | string | undefined;

export function amountToMoney(a: Amount, fallbackCurrency: string): Money | undefined {
  if (a === undefined) return undefined;
  const text = typeof a === 'string' ? a : a['#text'];
  const currency = typeof a === 'string' ? fallbackCurrency : (a['@_currencyID'] ?? fallbackCurrency);
  const cents = toCents(text);
  return cents === undefined ? undefined : { amountCents: cents, currency };
}

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s : undefined;
}

function int(v: unknown): number | undefined {
  const s = str(v);
  if (s === undefined) return undefined;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : undefined;
}

function isoDate(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export interface TradingItem {
  ItemID?: string;
  Title?: string;
  SKU?: string;
  ApplicationData?: string;
  ListingType?: string;
  Quantity?: string;
  QuantityAvailable?: string;
  Description?: string;
  ConditionDisplayName?: string;
  Currency?: string;
  BuyItNowPrice?: Amount;
  StartPrice?: Amount;
  SellingStatus?: { CurrentPrice?: Amount; QuantitySold?: string; ListingStatus?: string };
  ListingDetails?: { StartTime?: string; EndTime?: string; ViewItemURL?: string };
  PictureDetails?: { GalleryURL?: string; PictureURL?: string[] };
  PrimaryCategory?: { CategoryID?: string; CategoryName?: string };
  ItemSpecifics?: { NameValueList?: { Name?: string; Value?: string[] }[] };
}

/** The item id OpenVend leaves in a listing's ApplicationData, which holds 32 characters: a UUID without its dashes. */
export const noteForItem = (itemId: string): string => itemId.replaceAll('-', '');

function itemIdFrom(note: string | undefined): string | undefined {
  const m = /^([0-9a-f]{8})([0-9a-f]{4})([1-8][0-9a-f]{3})([89ab][0-9a-f]{3})([0-9a-f]{12})$/.exec(note ?? '');
  return m ? m.slice(1).join('-') : undefined;
}

function specific(item: TradingItem, ...names: string[]): string | undefined {
  const wanted = names.map((n) => n.toLowerCase());
  for (const nv of item.ItemSpecifics?.NameValueList ?? []) {
    if (nv.Name && wanted.includes(nv.Name.toLowerCase())) {
      const v = nv.Value?.filter(Boolean).join(', ');
      if (v) return v;
    }
  }
  return undefined;
}

/** eBay SellingStatus.ListingStatus to ours. Completed means it ended with a sale. */
export function mapListingStatus(item: TradingItem): ListingStatus {
  const status = item.SellingStatus?.ListingStatus;
  const sold = int(item.SellingStatus?.QuantitySold) ?? 0;
  const quantity = int(item.Quantity);
  switch (status) {
    case 'Active':
      return quantity !== undefined && sold >= quantity ? 'sold' : 'active';
    case 'Completed':
    case 'Ended':
      return sold > 0 ? 'sold' : 'ended';
    case undefined:
      return 'active';
    default:
      return 'unknown';
  }
}

/** A Trading API item (from GetMyeBaySelling or GetItem) to the contract's listing shape. */
export function mapItem(
  item: TradingItem,
  opts: { currency: string; viewItemUrl: (id: string) => string; status?: ListingStatus },
): ExternalListingInput | null {
  const id = str(item.ItemID);
  if (!id) return null;
  const quantity = int(item.Quantity);
  const sold = int(item.SellingStatus?.QuantitySold) ?? 0;
  const available = int(item.QuantityAvailable) ?? (quantity !== undefined ? Math.max(0, quantity - sold) : undefined);
  const currency = str(item.Currency) ?? opts.currency;
  const price =
    amountToMoney(item.SellingStatus?.CurrentPrice, currency) ??
    amountToMoney(item.BuyItNowPrice, currency) ??
    amountToMoney(item.StartPrice, currency);
  const pictures = item.PictureDetails?.PictureURL?.filter((u) => /^https?:\/\//.test(u)) ?? [];
  if (!pictures.length && item.PictureDetails?.GalleryURL) pictures.push(item.PictureDetails.GalleryURL);

  const listing: ExternalListingInput = {
    externalId: id,
    url: str(item.ListingDetails?.ViewItemURL) ?? opts.viewItemUrl(id),
    status: opts.status ?? mapListingStatus(item),
    title: str(item.Title) ?? `eBay item ${id}`,
    photoUrls: pictures,
    extra: { listingType: str(item.ListingType) ?? null },
  };
  if (price) listing.price = price;
  if (available !== undefined) listing.quantity = available;
  const optional = {
    description: str(item.Description),
    sku: str(item.SKU),
    itemId: itemIdFrom(item.ApplicationData),
    condition: str(item.ConditionDisplayName),
    category: str(item.PrimaryCategory?.CategoryName),
    brand: specific(item, 'Brand'),
    size: specific(item, 'Size', "Size (Women's)", "Size (Men's)", 'US Shoe Size', 'Size Type'),
    listedAt: isoDate(item.ListingDetails?.StartTime),
  };
  for (const [k, v] of Object.entries(optional)) {
    if (v !== undefined) (listing as Record<string, unknown>)[k] = v;
  }
  return listing;
}

// ---- Fulfillment API orders --------------------------------------------------------------

export interface FulfillmentAmount {
  value?: string;
  currency?: string;
}

export interface FulfillmentLineItem {
  lineItemId?: string;
  legacyItemId?: string;
  sku?: string;
  quantity?: number;
  lineItemCost?: FulfillmentAmount;
}

/**
 * Order fields OpenVend reads. The order also carries buyer and shipping data; none of it
 * is read or stored (see docs/ebay.md, Marketplace Account Deletion).
 */
export interface FulfillmentOrder {
  orderId?: string;
  creationDate?: string;
  cancelStatus?: { cancelState?: string };
  /** PAID, PENDING, FAILED, FULLY_REFUNDED or PARTIALLY_REFUNDED. */
  orderPaymentStatus?: string;
  lineItems?: FulfillmentLineItem[];
}

export interface OrdersPage {
  orders?: FulfillmentOrder[];
  total?: number;
  limit?: number;
  offset?: number;
  next?: string;
}

export function mapOrder(order: FulfillmentOrder, fallbackCurrency: string): ExternalSaleInput[] {
  const orderId = str(order.orderId);
  const soldAt = isoDate(order.creationDate);
  if (!orderId || !soldAt) return [];
  const cancelled = order.cancelStatus?.cancelState === 'CANCELED';
  const awaitingPayment = order.orderPaymentStatus === 'PENDING' || order.orderPaymentStatus === 'FAILED';
  const sales: ExternalSaleInput[] = [];
  for (const line of order.lineItems ?? []) {
    const itemId = str(line.legacyItemId);
    if (!itemId) continue;
    const cents = toCents(line.lineItemCost?.value);
    const sale: ExternalSaleInput = {
      externalListingId: itemId,
      orderId,
      lineId: str(line.lineItemId) ?? orderId,
      quantity: line.quantity && line.quantity > 0 ? line.quantity : 1,
      soldAt,
      cancelled,
      awaitingPayment,
    };
    if (cents !== undefined) sale.price = { amountCents: cents, currency: line.lineItemCost?.currency ?? fallbackCurrency };
    const sku = str(line.sku);
    if (sku) sale.sku = sku;
    sales.push(sale);
  }
  return sales;
}
