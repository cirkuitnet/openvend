import { z } from 'zod';
import { ExternalListing, ExternalSale, FieldOffer, ListingDetails, ListingRenewal, ListingStatus, MarketplaceId, Money, PostingDetails } from './listing.js';

/**
 * Marketplace job types. Every adapter, whether it runs inside the server (API adapters like
 * eBay) or in a browser worker / extension (Facebook, Poshmark, ...), implements the same
 * verbs with the same payload and result shapes, so the server applies results the
 * same way regardless of who did the work.
 */
export const MarketplaceJobType = z.enum(['import_listings', 'check_sales', 'delist', 'post_listing', 'read_details', 'renew_listings']);
export type MarketplaceJobType = z.infer<typeof MarketplaceJobType>;

// ---- payloads -------------------------------------------------------------------------------

export const ImportListingsPayload = z.object({
  accountId: z.uuid(),
  /**
   * Listings the server already knows for this account. Adapters may skip expensive detail
   * fetches for these and return summary fields only.
   */
  knownExternalIds: z.array(z.string()).default([]),
  /** Stop after reading this many listings from the top of the list. Absent: read to the end. */
  maxListings: z.number().int().positive().optional(),
  /** Only what is for sale: nothing else would come in anyway. */
  unsoldOnly: z.boolean().optional(),
  /** With `unsoldOnly`: listings believed to be up. Of those that aren't, report the ones that sold. */
  activeExternalIds: z.array(z.string()).optional(),
});
export type ImportListingsPayload = z.infer<typeof ImportListingsPayload>;

export const CheckSalesPayload = z.object({
  accountId: z.uuid(),
  /** Report sales at or after this instant. */
  since: z.iso.datetime({ offset: true }),
  /** Listings currently believed active, for adapters that detect sales by listing status. */
  activeExternalIds: z.array(z.string()).default([]),
  /** Stop after reading this many listings from the top of the list. Absent: read to the end. */
  maxListings: z.number().int().positive().optional(),
});
export type CheckSalesPayload = z.infer<typeof CheckSalesPayload>;

export const DelistReason = z.enum(['sold_elsewhere', 'manual', 'item_archived']);
export type DelistReason = z.infer<typeof DelistReason>;

export const DelistPayload = z.object({
  accountId: z.uuid(),
  listingId: z.uuid(),
  externalId: z.string(),
  url: z.url().optional(),
  reason: DelistReason,
  /** Adapter extras stored at import time (ExternalListing.extra). */
  extra: z.record(z.string(), z.unknown()).optional(),
  /** Look for the listing among this many from the top of the list. Absent: in all of them. */
  maxListings: z.number().int().positive().optional(),
});
export type DelistPayload = z.infer<typeof DelistPayload>;

/**
 * Put an item up as a new listing. The server sends one at a time, and repeats one whose answer got
 * lost only where the descriptor says that is safe. A worker reports `publishing` right before the
 * step that makes the listing public, and stops there unless the server agrees (ProgressRequest).
 */
export const PostListingPayload = z.object({
  accountId: z.uuid(),
  itemId: z.uuid(),
  title: z.string(),
  description: z.string(),
  /** The price for this marketplace, markup included. */
  price: Money,
  quantity: z.number().int().positive(),
  /** Photos on the OpenVend server, cover first. */
  photoIds: z.array(z.uuid()).min(1),
  sku: z.string().optional(),
  condition: z.string().optional(),
  brand: z.string().optional(),
  size: z.string().optional(),
  category: z.string().optional(),
  /** What a person filled in for this marketplace. */
  details: PostingDetails.optional(),
  /** What the account's settings say about listing on this marketplace, in its own terms. */
  settings: z.record(z.string(), z.unknown()).optional(),
  /** Workers: this account's listings with the same title. The new one is none of these. */
  knownExternalIds: z.array(z.string()).optional(),
});
export type PostListingPayload = z.infer<typeof PostListingPayload>;

/** Open these listings one by one and read what the seller's list doesn't show. */
export const ReadDetailsPayload = z.object({
  accountId: z.uuid(),
  externalIds: z.array(z.string()).min(1),
});
export type ReadDetailsPayload = z.infer<typeof ReadDetailsPayload>;

/** Renew listings that are up. The marketplace has the last word on which ones it lets go. */
export const RenewListingsPayload = z.object({
  accountId: z.uuid(),
  /** Asked for by a person, in this order: go looking for these. */
  wanted: z.array(z.string()).default([]),
  /** Fine to renew too, whichever the marketplace offers. */
  others: z.array(z.string()).default([]),
  /** Stop after renewing this many. */
  max: z.number().int().positive(),
});
export type RenewListingsPayload = z.infer<typeof RenewListingsPayload>;

export const JobPayloads = {
  import_listings: ImportListingsPayload,
  check_sales: CheckSalesPayload,
  delist: DelistPayload,
  post_listing: PostListingPayload,
  read_details: ReadDetailsPayload,
  renew_listings: RenewListingsPayload,
} as const;
export type JobPayload<T extends MarketplaceJobType> = z.infer<(typeof JobPayloads)[T]>;

// ---- results --------------------------------------------------------------------------------

export const ImportListingsResult = z.object({
  listings: z.array(ExternalListing),
  /**
   * True when `listings` is every active listing on the account. Only then does the server
   * treat a known active listing that is missing from the result as ended.
   */
  complete: z.boolean(),
  /** How many listings this visit read, counting those already sent with `/progress`. */
  scanned: z.number().int().nonnegative().optional(),
  /**
   * False when the visit stopped before the end of the list: more listings are waiting for the
   * next one. Weaker than `complete`, which also vouches that none were missed on the way.
   */
  reachedEnd: z.boolean().default(true),
  /**
   * With `reachedEnd`: the marketplace itself said that there are no more. False when the list merely
   * stopped growing, which may be a page that stopped loading. Workers that don't say aren't sure either.
   */
  confirmed: z.boolean().optional(),
});
export type ImportListingsResult = z.infer<typeof ImportListingsResult>;
export type ImportListingsResultInput = z.input<typeof ImportListingsResult>;

export const CheckSalesResult = z.object({
  sales: z.array(ExternalSale).default([]),
  /** Status changes seen without an order record (typical for browser adapters). */
  statusUpdates: z
    .array(z.object({ externalId: z.string(), status: ListingStatus }))
    .default([]),
  /** Of the active listings that were seen: whether each is pending, by its id on the marketplace. */
  pending: z.record(z.string(), z.boolean()).optional(),
  /** The next check can start from here. */
  checkedUntil: z.iso.datetime({ offset: true }),
});
export type CheckSalesResult = z.infer<typeof CheckSalesResult>;
export type CheckSalesResultInput = z.input<typeof CheckSalesResult>;

export const DelistOutcome = z.enum([
  /** We ended it. */
  'ended',
  /** It was already ended or deleted. */
  'already_ended',
  /** It had already sold on this marketplace: possible double sale, needs a human. */
  'sold',
]);
export type DelistOutcome = z.infer<typeof DelistOutcome>;

export const DelistResult = z.object({
  outcome: DelistOutcome,
  message: z.string().max(2000).optional(),
});
export type DelistResult = z.infer<typeof DelistResult>;

export const PostListingResult = z.object({
  externalId: z.string().min(1).max(200),
  url: z.url().optional(),
  /** Adapter extras to hand back later, like ExternalListing.extra. */
  extra: z.record(z.string(), z.unknown()).optional(),
  /** What its form offered, so that the next item can be checked before a visit. */
  offers: FieldOffer.optional(),
});
export type PostListingResult = z.infer<typeof PostListingResult>;

export const ReadDetailsResult = z.object({
  /** Leaves out what was already sent with `/progress`. */
  details: z.array(ListingDetails),
  /** Listings whose page was gone or couldn't be read. */
  unread: z.array(z.string()).default([]),
});
export type ReadDetailsResult = z.infer<typeof ReadDetailsResult>;
export type ReadDetailsResultInput = z.input<typeof ReadDetailsResult>;

export const RenewListingsResult = z.object({
  /** Seen to be renewed. Leaves out what was already sent with `/progress`. */
  renewed: z
    .array(
      z.object({
        externalId: z.string(),
        /** What the marketplace says about the next time. */
        renewal: ListingRenewal.optional(),
      }),
    )
    .default([]),
  /** Tried or looked for, without success. */
  refused: z.array(z.string()).default([]),
  /** False: the marketplace had nothing else to renew, so whatever is left of the payload can't be. */
  more: z.boolean().default(true),
});
export type RenewListingsResult = z.infer<typeof RenewListingsResult>;
export type RenewListingsResultInput = z.input<typeof RenewListingsResult>;

export const JobResults = {
  import_listings: ImportListingsResult,
  check_sales: CheckSalesResult,
  delist: DelistResult,
  post_listing: PostListingResult,
  read_details: ReadDetailsResult,
  renew_listings: RenewListingsResult,
} as const;
export type JobResult<T extends MarketplaceJobType> = z.infer<(typeof JobResults)[T]>;

// ---- failures -------------------------------------------------------------------------------

export const JobErrorCode = z.enum([
  /** Session gone; a human must log in again (live sign-in, extension, or OAuth reconnect). */
  'auth_required',
  /** Checkpoint, captcha, "temporarily blocked": stop touching this account. */
  'checkpoint',
  'rate_limited',
  'not_found',
  /** This item or job can't be done as it is. Trying again changes nothing until a person changes something. */
  'unsupported',
  /** Network or 5xx; safe to retry. */
  'transient',
  'error',
]);
export type JobErrorCode = z.infer<typeof JobErrorCode>;

export const JobError = z.object({
  code: JobErrorCode,
  message: z.string().max(4000),
  /** Defaults by code: transient and rate_limited retry, everything else does not. */
  retryable: z.boolean().optional(),
  /** Seconds to wait before a retry (rate limits). */
  retryAfterSeconds: z.number().int().positive().max(86_400).optional(),
  /**
   * The worker had begun changing the listing when this failed, so the change may have gone
   * through. A retry that finds the listing sold then takes it for its own work, not a sale.
   * A new listing may be up, so nobody but a person tries that again.
   */
  acted: z.boolean().optional(),
  /**
   * The marketplace itself said the new listing didn't go up, although publishing had begun: it asked
   * for something first. So it isn't "may be up", and it can be tried again once that is settled.
   */
  notUp: z.boolean().optional(),
  /** The marketplace needs answers about the item that only a person can give. */
  needsDetails: z.boolean().optional(),
  /** With `needsDetails`: what there is to choose from. */
  offers: FieldOffer.optional(),
  /** The account itself isn't ready, and this page of the marketplace settles it. Nothing else goes up until someone tries again. */
  accountUrl: z.url().optional(),
});
export type JobError = z.infer<typeof JobError>;

export function defaultRetryable(code: JobErrorCode): boolean {
  return code === 'transient' || code === 'rate_limited';
}

/** Throw from an adapter to fail a job with a specific code. */
export class AdapterError extends Error {
  constructor(
    readonly code: JobErrorCode,
    message: string,
    readonly options: { retryable?: boolean; retryAfterSeconds?: number; needsDetails?: boolean; offers?: FieldOffer; accountUrl?: string; notUp?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AdapterError';
  }

  toJobError(): JobError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.options.retryable ?? defaultRetryable(this.code),
      ...(this.options.retryAfterSeconds ? { retryAfterSeconds: this.options.retryAfterSeconds } : {}),
      ...(this.options.needsDetails ? { needsDetails: true } : {}),
      ...(this.options.offers ? { offers: this.options.offers } : {}),
      ...(this.options.accountUrl ? { accountUrl: this.options.accountUrl } : {}),
      ...(this.options.notUp ? { notUp: true } : {}),
    };
  }
}

// ---- worker wire protocol -------------------------------------------------------------------

/** What a worker can do: which job types for which marketplaces. */
export const WorkerCapability = z.object({
  marketplace: MarketplaceId,
  jobTypes: z.array(MarketplaceJobType).min(1),
});
export type WorkerCapability = z.infer<typeof WorkerCapability>;

/** POST /api/worker/jobs/claim */
export const ClaimRequest = z.object({
  capabilities: z.array(WorkerCapability).min(1),
  /** Long-poll: wait up to this long for a job before answering 204. */
  waitSeconds: z.number().int().min(0).max(30).default(0),
});
export type ClaimRequest = z.infer<typeof ClaimRequest>;

export const ClaimedJob = z.object({
  id: z.uuid(),
  type: MarketplaceJobType,
  marketplace: MarketplaceId,
  accountId: z.uuid(),
  payload: z.record(z.string(), z.unknown()),
  attempt: z.number().int().positive(),
  leaseExpiresAt: z.iso.datetime({ offset: true }),
});
export type ClaimedJob = z.infer<typeof ClaimedJob>;

/** POST /api/worker/jobs/:id/complete */
export const CompleteRequest = z.object({ result: z.record(z.string(), z.unknown()) });
/** POST /api/worker/jobs/:id/fail */
export const FailRequest = z.object({ error: JobError });
/**
 * POST /api/worker/jobs/:id/progress. Saves part of a long visit, so an interrupted one loses
 * nothing and people can watch it move. What is sent here can be left out of the result.
 */
export const ProgressRequest = z.union([
  /** import_listings */
  z.object({
    listings: z.array(ExternalListing).max(500),
    scanned: z.number().int().nonnegative(),
    /** How many there will be, where the marketplace says so. Null: it doesn't. */
    expected: z.number().int().positive().nullable().optional(),
  }),
  /** read_details */
  ReadDetailsResult,
  /** renew_listings */
  z.object({ renewed: RenewListingsResult.shape.renewed.unwrap(), refused: z.array(z.string()) }),
  /**
   * post_listing: about to publish. Go on only if the server says yes, which it does once per job:
   * any other answer means someone else may have published it, or it isn't wanted any more.
   */
  z.object({ publishing: z.literal(true) }),
]);
export type ProgressRequest = z.infer<typeof ProgressRequest>;
/** POST /api/worker/jobs/:id/covers. First photos the browser showed during an import, so that the server needn't download them again. */
export const CoversRequest = z.object({
  covers: z
    .array(
      z.object({
        externalId: z.string().min(1).max(200),
        /** Where it came from, as in the listing's `photoUrls`. */
        url: z.url(),
        /** The file, in base64. */
        data: z.base64().max(1_400_000),
      }),
    )
    .min(1)
    .max(20),
});
export type CoversRequest = z.infer<typeof CoversRequest>;
/** POST /api/worker/jobs/:id/heartbeat */
export const HeartbeatRequest = z.object({
  /** Extend the lease by this many seconds from now. */
  extendSeconds: z.number().int().min(10).max(1800).default(120),
});
