export type EbayEnv = 'sandbox' | 'production';

export interface EbayEndpoints {
  authorize: string;
  token: string;
  api: string;
  trading: string;
  viewItem: (itemId: string) => string;
}

export const EBAY_ENDPOINTS: Record<EbayEnv, EbayEndpoints> = {
  production: {
    authorize: 'https://auth.ebay.com/oauth2/authorize',
    token: 'https://api.ebay.com/identity/v1/oauth2/token',
    api: 'https://api.ebay.com',
    trading: 'https://api.ebay.com/ws/api.dll',
    viewItem: (id) => `https://www.ebay.com/itm/${encodeURIComponent(id)}`,
  },
  sandbox: {
    authorize: 'https://auth.sandbox.ebay.com/oauth2/authorize',
    token: 'https://api.sandbox.ebay.com/identity/v1/oauth2/token',
    api: 'https://api.sandbox.ebay.com',
    trading: 'https://api.sandbox.ebay.com/ws/api.dll',
    viewItem: (id) => `https://sandbox.ebay.com/itm/${encodeURIComponent(id)}`,
  },
};

/**
 * OAuth scopes OpenVend asks the seller to grant.
 * - api_scope: base scope; also what the Trading API calls need with an OAuth token.
 * - sell.inventory: create and manage listings through the Inventory API (crosslisting to eBay).
 * - sell.account: business policies (payment/return/shipping), required to publish offers.
 * - sell.fulfillment: read orders, which is how sales are detected.
 */
export const EBAY_SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
] as const;

/** Trading API schema version sent with every call. */
export const TRADING_COMPATIBILITY_LEVEL = '1487';
