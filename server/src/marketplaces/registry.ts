import type {
  MarketplaceActions,
  MarketplaceDescriptor,
  MarketplaceJobType,
  PostListingPayload,
  PostingDetails,
} from '@openvend/contract';
import type { Account } from '../db/schema.js';
import { prepareFacebookListing } from './facebook/listing.js';

/** An adapter that runs inside the server, usually against an official API. */
export interface ServerAdapter<Ctx = unknown> extends MarketplaceActions<Ctx> {
  readonly descriptor: MarketplaceDescriptor & { executor: 'server' };
  /** Build the per-account context (API client with credentials) for one job. */
  context(account: Account): Promise<Ctx>;
  /** Has someone made the choices this marketplace needs before anything can be listed? Absent: it needs none. */
  readyToPost?(account: Pick<Account, 'settings'>): boolean;
}

/** Completes what the marketplace asks about an item, before a worker sets out to list it. `missing`: what a person has to say. */
export type PreparePost = (post: PostListingPayload) => { details: PostingDetails; missing: string[] };

/**
 * Marketplaces the server knows about. A worker-executed marketplace only needs a
 * descriptor here; its code lives in the browser worker / extension.
 */
export class MarketplaceRegistry {
  private readonly descriptors = new Map<string, MarketplaceDescriptor>();
  private readonly adapters = new Map<string, ServerAdapter>();
  private readonly prepares = new Map<string, PreparePost>();

  registerServerAdapter<Ctx>(adapter: ServerAdapter<Ctx>): this {
    this.descriptors.set(adapter.descriptor.id, adapter.descriptor);
    this.adapters.set(adapter.descriptor.id, adapter as ServerAdapter);
    return this;
  }

  registerWorkerMarketplace(descriptor: MarketplaceDescriptor & { executor: 'worker' }, preparePost?: PreparePost): this {
    this.descriptors.set(descriptor.id, descriptor);
    if (preparePost) this.prepares.set(descriptor.id, preparePost);
    return this;
  }

  get(id: string): MarketplaceDescriptor | undefined {
    return this.descriptors.get(id);
  }

  list(): MarketplaceDescriptor[] {
    return [...this.descriptors.values()];
  }

  serverAdapter(id: string): ServerAdapter | undefined {
    return this.adapters.get(id);
  }

  preparePost(id: string): PreparePost | undefined {
    return this.prepares.get(id);
  }

  supports(id: string, jobType: MarketplaceJobType): boolean {
    return this.descriptors.get(id)?.jobTypes.includes(jobType) ?? false;
  }
}

/**
 * Facebook Marketplace runs in the browser worker (worker/src/marketplaces/facebook). Putting
 * listings up (inventory/posting.ts) is off until someone switches it on for an account. Marking
 * them sold when the item sells elsewhere (inventory/take-down.ts) is on until switched off.
 */
export const facebookDescriptor = {
  id: 'facebook',
  displayName: 'Facebook Marketplace',
  executor: 'worker',
  jobTypes: ['import_listings', 'check_sales', 'delist', 'post_listing', 'read_details'],
  // Reads only the top of the list, and not in the quiet hours.
  salesPollMinutes: 60,
  importPollMinutes: 1440,
  auth: 'browser_session',
  text: {
    // Seen in use. Facebook doesn't document a limit.
    titleMax: 99,
    advice:
      'Buyers are local people who browse and skim. Title: what a neighbour would call the item, with brand and size, in plain ' +
      'words rather than a string of search terms. Description: friendly and short. Only about the first 200 characters show ' +
      'before "See more", so start with what it is, its size and its condition.',
  },
  pacing: {
    listingsPerDay: 500,
    salesCheckListings: 250,
    detailsPerDay: 100,
    detailsPerVisit: 10,
    photoSeconds: 15,
    delistsPerDay: 20,
    delistMinutes: 10,
    quietHours: { from: 23, to: 7 },
  },
} as const satisfies MarketplaceDescriptor;

export const prepareFacebookPost: PreparePost = (post) => prepareFacebookListing(post, post.details ?? {});
