import { z } from 'zod';

/** Lowercase slug that names a marketplace adapter, e.g. `ebay`, `facebook`, `poshmark`. */
export const MarketplaceId = z.string().regex(/^[a-z][a-z0-9_]{1,31}$/);
export type MarketplaceId = z.infer<typeof MarketplaceId>;

export const ListingStatus = z.enum([
  /** Live and buyable. */
  'active',
  /** Sold on this marketplace. */
  'sold',
  /** Ended, deleted or withdrawn without a sale (or for an unknown reason). */
  'ended',
  /** Exists but not published (draft, scheduled, pending review). */
  'draft',
  'unknown',
]);
export type ListingStatus = z.infer<typeof ListingStatus>;

/** Money in minor units (cents) to keep arithmetic exact. */
export const Money = z.object({
  amountCents: z.number().int().nonnegative(),
  currency: z.string().length(3),
});
export type Money = z.infer<typeof Money>;

/**
 * A listing as a marketplace reports it, normalized. Produced by adapters (server-side API
 * adapters and browser workers alike) and consumed by the server's importer.
 *
 * Never put buyer data in here.
 */
export const ExternalListing = z.object({
  /** The marketplace's own listing id (eBay ItemID, Facebook listing id, ...). */
  externalId: z.string().min(1).max(200),
  url: z.url().optional(),
  status: ListingStatus,
  title: z.string().max(500),
  description: z.string().max(100_000).optional(),
  price: Money.optional(),
  /** Remaining quantity on this marketplace. */
  quantity: z.number().int().nonnegative().optional(),
  /** Seller-defined SKU / custom label. OpenVend uses it for exact item matching. */
  sku: z.string().max(100).optional(),
  condition: z.string().max(200).optional(),
  brand: z.string().max(200).optional(),
  size: z.string().max(100).optional(),
  category: z.string().max(500).optional(),
  /** Full-size photo URLs, in display order. */
  photoUrls: z.array(z.url()).max(50).default([]),
  listedAt: z.iso.datetime({ offset: true }).optional(),
  /** Small marketplace-specific extras the adapter wants back later (e.g. listing format). */
  extra: z.record(z.string(), z.unknown()).optional(),
});
export type ExternalListing = z.infer<typeof ExternalListing>;
export type ExternalListingInput = z.input<typeof ExternalListing>;

/**
 * What a listing's own page says beyond the summary in the seller's list. Browser adapters read
 * it once per listing. No status: only the list decides what is up or sold.
 */
export const ListingDetails = ExternalListing.pick({
  externalId: true,
  description: true,
  condition: true,
  brand: true,
  size: true,
  category: true,
  photoUrls: true,
  listedAt: true,
}).extend({
  /** Whether the page itself offers to mark the listing sold. */
  canMarkSold: z.boolean().optional(),
});
export type ListingDetails = z.infer<typeof ListingDetails>;
export type ListingDetailsInput = z.input<typeof ListingDetails>;

/**
 * One sale (order line) of one listing. Identified by (orderId, lineId) per account so that
 * re-reporting the same sale is idempotent. No buyer fields, by design.
 */
export const ExternalSale = z.object({
  externalListingId: z.string().min(1).max(200),
  orderId: z.string().min(1).max(200),
  /** Line within the order; use orderId again when the marketplace has no line concept. */
  lineId: z.string().min(1).max(200),
  quantity: z.number().int().positive().default(1),
  price: Money.optional(),
  soldAt: z.iso.datetime({ offset: true }),
  /** A cancelled order: the item is available again. */
  cancelled: z.boolean().default(false),
  /**
   * The buyer committed but hasn't paid yet. It still counts as a sale (the item comes down
   * elsewhere so it can't sell twice); if the order is later cancelled, the item goes back.
   */
  awaitingPayment: z.boolean().default(false),
  sku: z.string().max(100).optional(),
});
export type ExternalSale = z.infer<typeof ExternalSale>;
export type ExternalSaleInput = z.input<typeof ExternalSale>;
