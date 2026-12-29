import type { ListingDetails, ListingField, MarketplaceActions, MarketplaceDescriptor, MarketplaceJobType, PostingDetails } from '@openvend/contract';
import type { Account } from '../db/schema.js';

/** An adapter that runs inside the server, usually against an official API. */
export interface ServerAdapter<Ctx = unknown> extends MarketplaceActions<Ctx> {
  readonly descriptor: MarketplaceDescriptor & { executor: 'server' };
  /** Build the per-account context (API client with credentials) for one job. */
  context(account: Account): Promise<Ctx>;
  /** Has someone made the choices this marketplace needs before anything can be listed? Absent: it needs none. */
  readyToPost?(account: Pick<Account, 'settings'>): boolean;
  /** What it asks about an item. For a marketplace whose questions don't fit in plain fields, see eBay's own routes. */
  readonly form?: ListingForm;
}

/** What is known about an item that can help to answer a marketplace's questions. */
export interface ItemFacts {
  title: string;
  brand?: string | null | undefined;
  size?: string | null | undefined;
  condition?: string | null | undefined;
  category?: string | null | undefined;
}

/** What a marketplace asks about an item, with what a person answered completed from what the item says. */
export type ListingForm = (item: ItemFacts, chosen: PostingDetails) => { fields: ListingField[]; details: PostingDetails };

/** Works out fields the marketplace gives only in its own terms. */
export type DetailsCompleter = (details: ListingDetails) => { category?: string | undefined; size?: string | undefined };

export interface PreparedForm {
  fields: ListingField[];
  details: PostingDetails;
  /** Fields that can't stay empty, and are. */
  unanswered: ListingField[];
  /** What a person still has to say, as in "a condition". */
  missing: string[];
}

function isAnswered(field: ListingField, details: PostingDetails): boolean {
  if (field.id === 'category') return !!details.categoryId;
  if (field.id === 'condition') return !!details.conditionId;
  return !!details.aspects?.[field.id]?.length;
}

/** Why a marketplace can't be used on this server yet, and where to read how to change that. */
export interface ServerSetup {
  text: string;
  url: string;
}

/**
 * Marketplaces the server knows about. A worker-executed marketplace only needs a
 * descriptor here; its code lives in the browser worker / extension.
 */
export class MarketplaceRegistry {
  private readonly descriptors = new Map<string, MarketplaceDescriptor>();
  private readonly adapters = new Map<string, ServerAdapter>();
  private readonly forms = new Map<string, ListingForm>();
  private readonly completers = new Map<string, DetailsCompleter>();
  private readonly unavailable: { descriptor: MarketplaceDescriptor; setup: ServerSetup }[] = [];

  registerServerAdapter<Ctx>(adapter: ServerAdapter<Ctx>): this {
    this.descriptors.set(adapter.descriptor.id, adapter.descriptor);
    this.adapters.set(adapter.descriptor.id, adapter as ServerAdapter);
    if (adapter.form) this.forms.set(adapter.descriptor.id, adapter.form);
    return this;
  }

  registerWorkerMarketplace(
    descriptor: MarketplaceDescriptor & { executor: 'worker' },
    form?: ListingForm,
    complete?: DetailsCompleter,
  ): this {
    this.descriptors.set(descriptor.id, descriptor);
    if (form) this.forms.set(descriptor.id, form);
    if (complete) this.completers.set(descriptor.id, complete);
    return this;
  }

  /** People see that it exists and what it needs. Nothing else works with it. */
  registerUnavailable(descriptor: MarketplaceDescriptor, setup: ServerSetup): this {
    this.unavailable.push({ descriptor, setup });
    return this;
  }

  get(id: string): MarketplaceDescriptor | undefined {
    return this.descriptors.get(id);
  }

  list(): MarketplaceDescriptor[] {
    return [...this.descriptors.values()];
  }

  listUnavailable(): readonly { descriptor: MarketplaceDescriptor; setup: ServerSetup }[] {
    return this.unavailable;
  }

  serverAdapter(id: string): ServerAdapter | undefined {
    return this.adapters.get(id);
  }

  /** What a listing's page says about it, with what follows from the marketplace's own ids and names. */
  completeDetails(id: string, details: ListingDetails): ListingDetails {
    const more = Object.entries(this.completers.get(id)?.(details) ?? {}).filter(([, v]) => v);
    return { ...Object.fromEntries(more), ...details };
  }

  hasForm(id: string): boolean {
    return this.forms.has(id);
  }

  /** Null: it asks nothing, or in its own way. */
  prepare(id: string, item: ItemFacts, chosen: PostingDetails): PreparedForm | null {
    const form = this.forms.get(id)?.(item, chosen);
    if (!form) return null;
    const unanswered = form.fields.filter((f) => f.needs && !isAnswered(f, form.details));
    return { ...form, unanswered, missing: unanswered.map((f) => f.needs!) };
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
  name: 'Facebook',
  displayName: 'Facebook Marketplace',
  executor: 'worker',
  jobTypes: ['import_listings', 'check_sales', 'delist', 'post_listing', 'read_details', 'renew_listings'],
  // Reads only the top of the list, and not in the quiet hours.
  salesPollMinutes: 60,
  importPollMinutes: 1440,
  auth: 'browser_session',
  // Its form drops the point from "12.50" and asks for $1,250.
  price: { wholeUnits: true, minCents: 100 },
  listingsUrl: 'https://www.facebook.com/marketplace/you/selling',
  // Seven days is what its pages say. How often is up to Facebook: guides say five times.
  // Its window shows 20, the newest first, and there is no other place to renew one. Seen on a real account.
  renew: { afterDays: 7, perDay: 50, perVisit: 10, offers: 20 },
  asks: 'Category and condition. If you skip this, OpenVend fills them in from the item.',
  text: {
    // Seen in use. Facebook doesn't document a limit.
    titleMax: 99,
    advice:
      'Buyers are local people who browse and skim. Title: what a neighbour would call the item, with brand and size, in plain ' +
      'words rather than a string of search terms. Description: friendly and short. Only about the first 200 characters show ' +
      'before "See more", so start with what it is, its size and its condition.',
  },
  pacing: {
    listingsPerDay: 0,
    salesCheckListings: 300,
    detailsPerDay: 300,
    detailsPerVisit: 10,
    photoSeconds: 15,
    delistsPerDay: 20,
    delistMinutes: 10,
    quietHours: { from: 23, to: 7 },
  },
} as const satisfies MarketplaceDescriptor;
