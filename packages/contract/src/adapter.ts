import type {
  CheckSalesPayload,
  CheckSalesResultInput,
  DelistPayload,
  DelistResult,
  ImportListingsPayload,
  ImportListingsResultInput,
  MarketplaceJobType,
  PostListingPayload,
  PostListingResult,
  ReadDetailsPayload,
  ReadDetailsResultInput,
} from './jobs.js';

/**
 * Where an adapter's actions run.
 * - `server`: inside the OpenVend server, through an official API (eBay, Etsy, Shopify).
 * - `worker`: in a browser worker or the browser extension, which claim jobs over HTTP.
 */
export type AdapterExecutor = 'server' | 'worker';

/** Limits for marketplaces used through a browser, to keep the load on them small. */
export interface Pacing {
  /** The first import reads this many more listings each day until it has them all. 0: all in one visit. */
  listingsPerDay: number;
  /** A sales check reads this many listings from the top. The regular import reads them all. */
  salesCheckListings: number;
  /**
   * Open at most this many listings a day to read their details, this many per visit. Listings
   * taken down or put up the same day count too. It starts lower and works up to this.
   */
  detailsPerDay: number;
  detailsPerVisit: number;
  /** Wait this long between photo downloads. */
  photoSeconds: number;
  /** Take down at most this many listings in 24 hours, this many minutes apart. */
  delistsPerDay: number;
  delistMinutes: number;
  /** Hours of the day, server time, without visits. Work a person asks for still runs. */
  quietHours: { from: number; to: number };
}

/** How a listing should read on a marketplace. */
export interface TextRules {
  /** Characters a title can have. */
  titleMax: number;
  /** For the AI that adapts an item's text, if someone switched that on. */
  advice: string;
}

/** Static description of a marketplace. The server registers one per supported marketplace. */
export interface MarketplaceDescriptor {
  id: string;
  displayName: string;
  executor: AdapterExecutor;
  /** Job types the adapter implements. */
  jobTypes: readonly MarketplaceJobType[];
  /** How often to check for sales. Browser adapters should be slow: every check loads pages. */
  salesPollMinutes: number;
  /** How often to run a full import. 0 = only on demand. */
  importPollMinutes: number;
  /** Login model, shown in the UI: OAuth (connect button) or a browser session (worker/extension). */
  auth: 'oauth' | 'browser_session';
  text?: TextRules;
  /** Posting the same item again gives back the listing that is already there, never a second one. */
  safeToRepost?: boolean;
  /** Set for browser marketplaces. */
  pacing?: Pacing;
}

/**
 * The adapter verbs. `Ctx` is runtime-specific: the server passes an API client bound to the
 * account; a browser worker passes a Playwright page; the extension passes its content-script
 * bridge. Throw `AdapterError` to fail with a specific code.
 */
export interface MarketplaceActions<Ctx> {
  importListings?(ctx: Ctx, payload: ImportListingsPayload): Promise<ImportListingsResultInput>;
  checkSales?(ctx: Ctx, payload: CheckSalesPayload): Promise<CheckSalesResultInput>;
  delist?(ctx: Ctx, payload: DelistPayload): Promise<DelistResult>;
  postListing?(ctx: Ctx, payload: PostListingPayload): Promise<PostListingResult>;
  readDetails?(ctx: Ctx, payload: ReadDetailsPayload): Promise<ReadDetailsResultInput>;
}
