import { AdapterError } from '@openvend/contract';
import type { EbayConfig } from '../../config.js';
import { EBAY_ENDPOINTS, EBAY_SCOPES } from './constants.js';

/** What OpenVend stores (sealed) per eBay account. */
export interface EbayCredentials {
  accessToken: string;
  /** ISO time */
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
  scopes: string[];
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  token_type: string;
}

export function authorizeUrl(config: EbayConfig, state: string): string {
  const url = new URL(EBAY_ENDPOINTS[config.env].authorize);
  url.searchParams.set('client_id', config.clientId);
  // eBay wants the RuName here, not a URL. The RuName maps to the accepted URL in the portal.
  url.searchParams.set('redirect_uri', config.ruName);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', EBAY_SCOPES.join(' '));
  url.searchParams.set('state', state);
  return url.toString();
}

/**
 * Pull `code` and `state` out of whatever the user pastes: the full redirected URL (eBay's
 * default success page carries them in its query string) or a bare code.
 */
export function parsePastedAuthResponse(input: string): { code: string; state: string | null } | null {
  const text = input.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      const code = u.searchParams.get('code');
      return code ? { code, state: u.searchParams.get('state') } : null;
    } catch {
      return null;
    }
  }
  // A bare code may arrive still URL-encoded.
  return { code: text.includes('%') ? decodeURIComponent(text) : text, state: null };
}

async function tokenRequest(
  config: EbayConfig,
  body: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<TokenResponse> {
  const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
  let res: Response;
  try {
    res = await fetchImpl(EBAY_ENDPOINTS[config.env].token, {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (cause) {
    throw new AdapterError('transient', `eBay token endpoint unreachable: ${String(cause)}`, { cause });
  }
  const text = await res.text();
  if (!res.ok) {
    let err: { error?: string; error_description?: string } = {};
    try {
      err = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (res.status >= 500 || res.status === 429) {
      throw new AdapterError(res.status === 429 ? 'rate_limited' : 'transient', `eBay token endpoint: ${res.status}`);
    }
    if (err.error === 'invalid_grant') {
      throw new AdapterError('auth_required', `eBay rejected the grant: ${err.error_description ?? 'invalid_grant'}`);
    }
    throw new AdapterError('error', `eBay token request failed (${res.status}): ${err.error_description ?? err.error ?? text.slice(0, 200)}`);
  }
  return JSON.parse(text) as TokenResponse;
}

export async function exchangeCode(
  config: EbayConfig,
  code: string,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<EbayCredentials> {
  const t = await tokenRequest(
    config,
    { grant_type: 'authorization_code', code, redirect_uri: config.ruName },
    fetchImpl,
  );
  if (!t.refresh_token) throw new AdapterError('error', 'eBay returned no refresh token');
  return {
    accessToken: t.access_token,
    accessTokenExpiresAt: new Date(now + t.expires_in * 1000).toISOString(),
    refreshToken: t.refresh_token,
    refreshTokenExpiresAt: new Date(now + (t.refresh_token_expires_in ?? 0) * 1000).toISOString(),
    scopes: [...EBAY_SCOPES],
  };
}

export async function refreshAccessToken(
  config: EbayConfig,
  creds: EbayCredentials,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<EbayCredentials> {
  if (new Date(creds.refreshTokenExpiresAt).getTime() <= now) {
    throw new AdapterError('auth_required', 'eBay refresh token expired; reconnect the account');
  }
  const t = await tokenRequest(
    config,
    { grant_type: 'refresh_token', refresh_token: creds.refreshToken, scope: creds.scopes.join(' ') },
    fetchImpl,
  );
  return {
    ...creds,
    accessToken: t.access_token,
    accessTokenExpiresAt: new Date(now + t.expires_in * 1000).toISOString(),
  };
}

/** A token for the app itself, for what isn't about one seller (categories, conditions). */
export async function applicationToken(
  config: EbayConfig,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  const t = await tokenRequest(config, { grant_type: 'client_credentials', scope: EBAY_SCOPES[0] }, fetchImpl);
  return { token: t.access_token, expiresAt: now + t.expires_in * 1000 };
}
