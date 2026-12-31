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
  RenewListingsPayload,
  RenewListingsResultInput,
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
  /**
   * A listing that sold elsewhere comes down right away: in the quiet hours too, and a visit that only
   * reads is called off for it and starts again later. So that it doesn't sell twice.
   */
  urgentTakeDowns?: boolean;
  /** Look for sales in the quiet hours too, so that what sold comes down elsewhere. */
  salesChecksAtNight?: boolean;
  /** Hours of the day, server time, without visits. Work a person asks for still runs. */
  quietHours: { from: number; to: number };
}

/**
 * A marketplace's own way to move a listing that is up back to the top, without making a new one:
 * Facebook's "Renew", or Poshmark's sharing. These are the defaults; what the marketplace says about a
 * single listing (ExternalListing.renewal) counts more.
 */
export interface RenewRules {
  /** Possible this many days after it was listed or last renewed. */
  afterDays: number;
  /** Renew at most this many in 24 hours, and this many per visit. */
  perDay: number;
  perVisit: number;
  /** It offers only this many at a time: of those that can be renewed, the ones listed last. The next move up as these are renewed. */
  offers?: number;
}

/** How a listing should read on a marketplace. */
export interface TextRules {
  /** Characters a title can have. */
  titleMax: number;
  /** Characters a description can have. A longer one is cut at a sentence or a word. Absent: any length. */
  descriptionMax?: number;
  /** For the AI that adapts an item's text, if someone switched that on. */
  advice: string;
}

/** What a price has to look like on a marketplace. */
export interface PriceRules {
  /** No cents: 12.50 becomes 13. */
  wholeUnits?: boolean;
  /** The lowest price it takes. */
  minCents?: number;
  /** The highest. An item that costs more can't go up there. */
  maxCents?: number;
}

/** One thing a marketplace asks about an item, beyond what every item has. */
export interface ListingField {
  /**
   * `category` and `condition` are kept as such in PostingDetails; anything else becomes one of its
   * `aspects`, under this id.
   */
  id: string;
  label: string;
  /** What there is to choose from. Empty: any text. */
  options: { id: string; name: string }[];
  /** For what can't be left out: how to ask for it, as in "Facebook needs a condition". */
  needs?: string;
}

/**
 * Static description of a marketplace. The server registers one per supported marketplace, and the
 * app draws its menus, forms and hints from it, so nothing else has to know a marketplace by name.
 */
export interface MarketplaceDescriptor {
  id: string;
  /** What the app calls it, short enough for a button. */
  name: string;
  /** In full, where there is room. */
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
  /** The longest side a photo needs there, in pixels. Smaller ones are left out. Absent: any size goes. */
  minPhotoSide?: number;
  /** Absent: any price goes. */
  price?: PriceRules;
  /** The page where a seller sees everything they have up, for when only a look can tell. */
  listingsUrl?: string;
  /** What it asks about an item, in a sentence or two for a tooltip. Absent: nothing. */
  asks?: string;
  /** For a marketplace where an account needs settings before anything can be listed. */
  setup?: {
    /** Finishes "eBay lists nothing for ... until". */
    until: string;
    /** The same as a short instruction. */
    hint: string;
  };
  /** Posting the same item again gives back the listing that is already there, never a second one. */
  safeToRepost?: boolean;
  /**
   * Whether old listings can be renewed there. Never left out, so that every new marketplace gets an
   * answer. With rules, its adapter does `renew_listings`, and the app offers Renew by itself. Null
   * where listings don't sink, renew by themselves, or cost a fee each time.
   */
  renew: RenewRules | null;
  /**
   * For browser marketplaces: when a worker may take a listing down by itself. `sold_only`, also when
   * absent: only when its item sold, because all it can do there is say "sold" (Facebook). `any`:
   * whatever the reason, because it can hide a listing without saying why. An API always can.
   */
  takeDown?: 'sold_only' | 'any';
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
  renewListings?(ctx: Ctx, payload: RenewListingsPayload): Promise<RenewListingsResultInput>;
}
