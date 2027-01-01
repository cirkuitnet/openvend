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

/** What a marketplace says about renewing one listing. */
export const ListingRenewal = z.object({
  /** Days until it can be renewed. 0: now. */
  inDays: z.number().int().nonnegative(),
  /** How often it still can be. Absent: no limit known. */
  left: z.number().int().nonnegative().optional(),
});
export type ListingRenewal = z.infer<typeof ListingRenewal>;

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
  /** Still up, but the seller promised it to someone. Absent: not known, or the marketplace has no such thing. */
  pending: z.boolean().optional(),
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
  renewal: ListingRenewal.optional(),
  /** Its place in the marketplace's own list, the newest first, from 1. */
  position: z.number().int().positive().optional(),
  /** The OpenVend item this listing was posted from, where the marketplace kept a note of it. */
  itemId: z.uuid().optional(),
  /** Small marketplace-specific extras the adapter wants back later (e.g. listing format). */
  extra: z.record(z.string(), z.unknown()).optional(),
});
export type ExternalListing = z.infer<typeof ExternalListing>;
export type ExternalListingInput = z.input<typeof ExternalListing>;

/** What a marketplace wants to know about an item beyond the item's own fields. All optional: an adapter works out what it can. */
export const PostingDetails = z.object({
  /** The marketplace's own category. */
  categoryId: z.string().max(100).optional(),
  /** Its name, to show without asking the marketplace. */
  categoryName: z.string().max(500).optional(),
  conditionId: z.string().max(50).optional(),
  /** Item specifics, like Brand or Color, with their values. */
  aspects: z.record(z.string().min(1).max(100), z.array(z.string().min(1).max(200)).max(50)).optional(),
  /** With its packaging, where shipping is charged by weight. */
  weightOz: z.number().int().positive().max(100_000).optional(),
  /** What the AI answered and nobody has looked at: `category`, `weight`, or the name of an aspect. */
  suggested: z.array(z.string().max(100)).max(100).optional(),
  /** Of those, required answers that are only a guess. The item waits until a person has seen them. */
  check: z.array(z.string().max(100)).max(100).optional(),
  /** The AI has answered this form, so an empty field is one it left empty, or that a person emptied. */
  aiFilled: z.boolean().optional(),
  /** Aspects the marketplace insisted on although its own list calls them optional, or doesn't have them. */
  alsoRequired: z.array(z.string().max(100)).max(50).optional(),
});
export type PostingDetails = z.infer<typeof PostingDetails>;

/** What a marketplace's form let choose from for one field, in one category. A form shows some lists only once it is open. */
export const FieldOffer = z.object({
  field: z.string().min(1).max(100),
  categoryId: z.string().min(1).max(100),
  /** In its words. Empty: it didn't ask for this at all. */
  options: z.array(z.string().min(1).max(200)).max(500),
});
export type FieldOffer = z.infer<typeof FieldOffer>;

/** How people and marketplaces write the sizes that are letters. */
const LETTER_SIZES: [RegExp, string][] = [
  [/^(xxs|2xs|(xx|extra extra|double extra|double x)[ -]?small)$/, 'xxs'],
  [/^(xs|(x|extra)[ -]?small)$/, 'xs'],
  [/^(s|small)$/, 's'],
  [/^(m|med|medium)$/, 'm'],
  [/^(l|large)$/, 'l'],
  [/^(xl|(x|extra)[ -]?large)$/, 'xl'],
  [/^(xxl|2xl|(xx|2x|extra extra|double extra|double x)[ -]?large)$/, '2xl'],
  [/^(xxxl|3xl|(xxx|3x|triple x)[ -]?large)$/, '3xl'],
];
const sizeWord = (text: string) => {
  const word = text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/^size:? /, '');
  return LETTER_SIZES.find(([re]) => re.test(word))?.[1] ?? word;
};

/** The size among a marketplace's own that someone means: "L (12-14)" for "L" or "Large". */
export function sizeAmong(options: readonly string[], said: string): string | undefined {
  const trimmed = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();
  const bare = (text: string) => trimmed(text.replace(/\s*\(.*$/, ''));
  const all = [...new Set(options)];
  // As it is written first: "2X" and "XXL" can be two sizes. When several fit, a person has to say which.
  for (const as of [trimmed, bare, sizeWord, (text: string) => sizeWord(bare(text))]) {
    const wanted = (as === trimmed || as === bare ? trimmed : sizeWord)(said);
    const fits = wanted ? all.filter((o) => as(o) === wanted) : [];
    if (fits.length) return fits.length === 1 ? fits[0] : undefined;
  }
  return undefined;
}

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
  /** The marketplace's own category, where it doesn't say the name. */
  categoryId: z.string().max(100).optional(),
  /** Everything the page names, such as Color, as the marketplace words it. A listing is opened only once. */
  attributes: z.record(z.string().max(100), z.string().max(200)).optional(),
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
