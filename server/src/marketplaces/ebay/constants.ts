export type EbayEnv = 'sandbox' | 'production';

export interface EbayEndpoints {
  authorize: string;
  token: string;
  api: string;
  /** The Media API has a host of its own. */
  media: string;
  trading: string;
  viewItem: (itemId: string) => string;
  /** Where a seller sets up business policies. */
  policies: string;
  /** The seller's own overview. eBay shows there what an account still has to do. */
  account: string;
}

export const EBAY_ENDPOINTS: Record<EbayEnv, EbayEndpoints> = {
  production: {
    authorize: 'https://auth.ebay.com/oauth2/authorize',
    token: 'https://api.ebay.com/identity/v1/oauth2/token',
    api: 'https://api.ebay.com',
    media: 'https://apim.ebay.com',
    trading: 'https://api.ebay.com/ws/api.dll',
    viewItem: (id) => `https://www.ebay.com/itm/${encodeURIComponent(id)}`,
    policies: 'https://www.ebay.com/bp',
    account: 'https://www.ebay.com/mye/myebay/summary',
  },
  sandbox: {
    authorize: 'https://auth.sandbox.ebay.com/oauth2/authorize',
    token: 'https://api.sandbox.ebay.com/identity/v1/oauth2/token',
    api: 'https://api.sandbox.ebay.com',
    media: 'https://apim.sandbox.ebay.com',
    trading: 'https://api.sandbox.ebay.com/ws/api.dll',
    viewItem: (id) => `https://sandbox.ebay.com/itm/${encodeURIComponent(id)}`,
    policies: 'https://www.bizpolicy.sandbox.ebay.com/businesspolicy',
    account: 'https://www.sandbox.ebay.com/mye/myebay/summary',
  },
};

/**
 * OAuth scopes OpenVend asks the seller to grant.
 * - api_scope: base scope; also what the Trading API calls need with an OAuth token.
 * - sell.inventory: uploading photos (Media API) for new listings.
 * - sell.account: reading, adding and changing the business policies (payment/return/shipping) new listings use.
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

/** Trading API site ids and the country a site is for. The REST APIs call the site `EBAY_<country>`. */
export const EBAY_SITE_COUNTRIES: Record<number, string> = {
  0: 'US', 2: 'CA', 3: 'GB', 15: 'AU', 16: 'AT', 23: 'BE', 71: 'FR', 77: 'DE', 101: 'IT', 123: 'BE', 146: 'NL',
  186: 'ES', 193: 'CH', 201: 'HK', 203: 'IN', 205: 'IE', 207: 'MY', 210: 'CA', 211: 'PH', 212: 'PL', 216: 'SG',
};
