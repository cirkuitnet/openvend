import type { ExternalListingInput, ListingDetailsInput, MarketplaceActions, MarketplaceJobType, RenewListingsResult } from '@openvend/contract';
import type { BrowserContext, Page } from 'playwright';

/** The first photo of a listing, as the browser loaded it. */
export interface Cover {
  externalId: string;
  url: string;
  body: Buffer;
}

export interface PageContext {
  context: BrowserContext;
  page: Page;
  /** Aborted with an error to throw when the visit must stop: someone wants the browser, or the job was called off. */
  signal?: AbortSignal;
  /** Nothing tries again by itself after this. */
  lastTry?: boolean;
  /** Call right before changing anything there: a visit that fails after this may have worked. */
  acting?(): void;
  /**
   * Call right before the step that makes a new listing public. Throws unless the server agrees,
   * which it does only once per job.
   */
  publishing?(): Promise<void>;
  /** One of the item's photos, as a JPEG. */
  photo?(id: string): Promise<Buffer>;
  /** Save part of an import, with how many listings there will be if that is known. Resolves to false if that didn't work: send those listings again. */
  report?(listings: ExternalListingInput[], scanned: number, expected?: number | null): Promise<boolean>;
  /** Hand over first photos of listings that `report` saved. */
  reportCovers?(covers: Cover[]): Promise<boolean>;
  /** The same for listings that were renewed, and for the details of a listing. */
  reportRenewed?(renewed: RenewListingsResult['renewed'], refused: string[]): Promise<boolean>;
  reportDetails?(details: ListingDetailsInput[], unread: string[]): Promise<boolean>;
}

/** A marketplace this worker can use through a browser. */
export interface BrowserAdapter extends MarketplaceActions<PageContext> {
  readonly id: string;
  readonly jobTypes: readonly MarketplaceJobType[];
  /** Where a person signs in. */
  readonly signInUrl: string;
  /**
   * The marketplace's id for the signed-in user. Null while there is none, and also while the
   * page is still asking for something (a code, a security check, "trust this device").
   */
  signedInUser(ctx: PageContext): Promise<string | null>;
  /**
   * For a marketplace that lets people sign in with another site's account, such as Google: is a cookie of
   * this domain part of its own session? The others are deleted once the person is in, so that the other
   * account isn't left signed in here. Absent: every cookie is kept.
   */
  keepsCookie?(domain: string): boolean;
}
