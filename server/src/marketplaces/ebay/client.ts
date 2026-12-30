import { AdapterError } from '@openvend/contract';
import { XMLParser } from 'fast-xml-parser';
import type { EbayConfig } from '../../config.js';
import { EBAY_ENDPOINTS, TRADING_COMPATIBILITY_LEVEL } from './constants.js';
import { type EbayCredentials, refreshAccessToken } from './oauth.js';

/** Trading API error codes that mean the user's token is no good. */
const AUTH_ERROR_CODES = new Set(['931', '932', '16110', '17470', '21916984', '21917053']);
/** Call limit exceeded. */
const RATE_LIMIT_CODES = new Set(['518', '21919144']);
/** The seller may not list more this month. */
const SELLING_LIMIT_CODES = new Set(['21919188']);
/** eBay-side failures worth retrying. */
const TRANSIENT_CODES = new Set(['10007', '16100']);

// Element paths that are lists even when there is only one entry. Everything else stays
// scalar, and values stay strings: eBay item ids overflow a double.
const ARRAY_PATHS = new Set([
  'GetMyeBaySellingResponse.ActiveList.ItemArray.Item',
  'GetMyeBaySellingResponse.SoldList.OrderTransactionArray.OrderTransaction',
]);
const ARRAY_NAMES = new Set(['Errors', 'PictureURL', 'NameValueList', 'Value', 'ShippingServiceDetails', 'ServiceType', 'ShippingCarrier']);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name, jpath) => ARRAY_NAMES.has(name) || ARRAY_PATHS.has(String(jpath)),
});

export interface TradingError {
  ShortMessage?: string;
  LongMessage?: string;
  ErrorCode?: string;
  SeverityCode?: 'Error' | 'Warning';
}

export class EbayTradingError extends AdapterError {
  constructor(
    code: ConstructorParameters<typeof AdapterError>[0],
    message: string,
    readonly errorCodes: string[],
    /** eBay's own words, without codes, to show to people. */
    readonly explanation = message,
    readonly response: Record<string, unknown> = {},
    options: ConstructorParameters<typeof AdapterError>[2] = {},
  ) {
    super(code, message, options);
    this.name = 'EbayTradingError';
  }
}

/** A REST API said no. */
export class EbayRestError extends AdapterError {
  constructor(
    message: string,
    readonly errorIds: string[],
    /** eBay's own words, without codes, to show to people. */
    readonly explanation: string,
  ) {
    super('error', message);
    this.name = 'EbayRestError';
  }
}

interface RestErrors {
  errors?: { errorId?: number; message?: string; longMessage?: string }[];
}

function restError(path: string, status: number, text: string): EbayRestError {
  let errors: NonNullable<RestErrors['errors']> = [];
  try {
    errors = (JSON.parse(text) as RestErrors).errors ?? [];
  } catch {
    /* not JSON */
  }
  const explanation = [...new Set(errors.flatMap((e) => e.longMessage || e.message || []))].join(' ');
  return new EbayRestError(
    `eBay ${path}: HTTP ${status}: ${text.slice(0, 500)}`,
    errors.map((e) => String(e.errorId ?? '')),
    explanation || `eBay said no (HTTP ${status}).`,
  );
}

export function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
}

export function parseXml(xml: string): Record<string, unknown> {
  return parser.parse(xml) as Record<string, unknown>;
}

/**
 * eBay API client bound to one seller account. Refreshes the access token as needed and
 * hands refreshed credentials to `onCredentials` so they can be persisted.
 */
export class EbayClient {
  private readonly endpoints;

  constructor(
    private readonly config: EbayConfig,
    private creds: EbayCredentials,
    private readonly onCredentials: (c: EbayCredentials) => Promise<void>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.endpoints = EBAY_ENDPOINTS[config.env];
  }

  get env() {
    return this.config.env;
  }

  get accountUrl(): string {
    return this.endpoints.account;
  }

  viewItemUrl(itemId: string): string {
    return this.endpoints.viewItem(itemId);
  }

  /** eBay's page with the seller's business policies, or the one to start using them. */
  policiesUrl(optedIn: boolean): string {
    return `${this.endpoints.policies}/${optedIn ? 'manage' : 'policyoptin'}`;
  }

  private async accessToken(force = false): Promise<string> {
    const expires = new Date(this.creds.accessTokenExpiresAt).getTime();
    if (force || expires - Date.now() < 120_000) {
      this.creds = await refreshAccessToken(this.config, this.creds, this.fetchImpl);
      await this.onCredentials(this.creds);
    }
    return this.creds.accessToken;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(60_000) });
    } catch (cause) {
      throw new AdapterError('transient', `eBay unreachable: ${String(cause)}`, { cause });
    }
  }

  /**
   * Call a Trading API (XML) verb. `body` is the inner XML of `<{call}Request>`. Returns the
   * parsed `{call}Response` element. Failures become AdapterErrors with eBay's error codes.
   */
  async trading(call: string, body: string): Promise<Record<string, unknown>> {
    const xml =
      `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<${call}Request xmlns="urn:ebay:apis:eBLBaseComponents">` +
      `<ErrorLanguage>en_US</ErrorLanguage><WarningLevel>High</WarningLevel>${body}</${call}Request>`;

    let retriedAuth = false;
    for (;;) {
      const res = await this.send(this.endpoints.trading, {
        method: 'POST',
        headers: {
          'content-type': 'text/xml; charset=utf-8',
          'x-ebay-api-call-name': call,
          'x-ebay-api-siteid': String(this.config.siteId),
          'x-ebay-api-compatibility-level': TRADING_COMPATIBILITY_LEVEL,
          'x-ebay-api-iaf-token': await this.accessToken(retriedAuth),
        },
        body: xml,
      });
      if (res.status >= 500) throw new AdapterError('transient', `eBay Trading ${call}: HTTP ${res.status}`);
      const parsed = parseXml(await res.text());
      const response = parsed[`${call}Response`] as Record<string, unknown> | undefined;
      if (!response) throw new AdapterError('transient', `eBay Trading ${call}: unexpected response`);
      const ack = String(response.Ack ?? '');
      if (ack === 'Success' || ack === 'Warning') return response;

      const errors = ((response.Errors as TradingError[] | undefined) ?? []).filter(
        (e) => e.SeverityCode !== 'Warning',
      );
      const codes = errors.map((e) => String(e.ErrorCode ?? ''));
      const message = errors.map((e) => `${e.ErrorCode}: ${e.LongMessage ?? e.ShortMessage}`).join('; ') || `Ack ${ack}`;
      const explanation = errors.map((e) => e.LongMessage ?? e.ShortMessage).filter(Boolean).join(' ') || message;
      const fail = (code: 'auth_required' | 'rate_limited' | 'transient' | 'error', retryAfterSeconds?: number) =>
        new EbayTradingError(code, `eBay ${call}: ${message}`, codes, explanation, response, retryAfterSeconds ? { retryAfterSeconds } : {});
      if (codes.some((c) => AUTH_ERROR_CODES.has(c))) {
        // Maybe just an access token eBay expired early: refresh once, then give up.
        if (!retriedAuth) {
          retriedAuth = true;
          continue;
        }
        throw fail('auth_required');
      }
      if (codes.some((c) => SELLING_LIMIT_CODES.has(c))) throw fail('rate_limited', 24 * 3600);
      if (codes.some((c) => RATE_LIMIT_CODES.has(c))) throw fail('rate_limited');
      if (codes.some((c) => TRANSIENT_CODES.has(c))) throw fail('transient');
      throw fail('error');
    }
  }

  /** Put a photo on eBay's picture service. Returns its address there, for a listing to use. */
  async uploadPhoto(jpeg: Buffer): Promise<string> {
    const form = new FormData();
    form.set('image', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'photo.jpg');
    const { imageUrl } = await this.rest<{ imageUrl?: string }>('POST', '/commerce/media/v1_beta/image/create_image_from_file', form, this.endpoints.media);
    if (!imageUrl) throw new AdapterError('transient', 'eBay took a photo but gave no address for it');
    return imageUrl;
  }

  /** Call a REST API (Sell APIs). `path` starts with `/sell/...`. */
  async rest<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, host = this.endpoints.api): Promise<T> {
    let retriedAuth = false;
    for (;;) {
      const res = await this.send(`${host}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${await this.accessToken(retriedAuth)}`,
          accept: 'application/json',
          // fetch() sets the type of a form itself.
          ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
      });
      if (res.status === 401) {
        if (!retriedAuth) {
          retriedAuth = true;
          continue;
        }
        throw new AdapterError('auth_required', `eBay ${path}: unauthorized`);
      }
      if (res.status === 429) {
        const after = Number(res.headers.get('retry-after')) || undefined;
        throw new AdapterError('rate_limited', `eBay ${path}: rate limited`, { retryAfterSeconds: after });
      }
      if (res.status >= 500) throw new AdapterError('transient', `eBay ${path}: HTTP ${res.status}`);
      const text = await res.text();
      if (!res.ok) {
        if (res.status === 403) {
          throw new AdapterError('auth_required', `eBay ${path}: forbidden (missing scope?): ${text.slice(0, 300)}`);
        }
        throw restError(path, res.status, text);
      }
      return (text ? JSON.parse(text) : {}) as T;
    }
  }
}
