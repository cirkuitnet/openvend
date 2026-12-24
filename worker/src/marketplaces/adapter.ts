import type { MarketplaceActions, MarketplaceJobType } from '@openvend/contract';
import type { BrowserContext, Page } from 'playwright';

export interface PageContext {
  context: BrowserContext;
  page: Page;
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
}
