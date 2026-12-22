import type {
  CheckSalesPayload,
  CheckSalesResultInput,
  DelistPayload,
  DelistResult,
  ImportListingsPayload,
  ImportListingsResultInput,
  MarketplaceJobType,
} from './jobs.js';

/**
 * Where an adapter's actions run.
 * - `server`: inside the OpenVend server, through an official API (eBay, Etsy, Shopify).
 * - `worker`: in a browser worker or the browser extension, which claim jobs over HTTP.
 */
export type AdapterExecutor = 'server' | 'worker';

/** Static description of a marketplace. The server registers one per supported marketplace. */
export interface MarketplaceDescriptor {
  id: string;
  displayName: string;
  executor: AdapterExecutor;
  /** Job types the adapter implements. */
  jobTypes: readonly MarketplaceJobType[];
  /** How often to check for sales. Browser adapters should be slow to stay under the radar. */
  salesPollMinutes: number;
  /** How often to run a full import. 0 = only on demand. */
  importPollMinutes: number;
  /** Login model, shown in the UI: OAuth (connect button) or a browser session (worker/extension). */
  auth: 'oauth' | 'browser_session';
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
}
