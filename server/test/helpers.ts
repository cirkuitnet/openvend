import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { type Services, buildApp, createServices } from '../src/app.js';
import { type Config, loadConfig } from '../src/config.js';
import { type Database, createDb, migrateToLatest } from '../src/db/index.js';

/**
 * Tests run against a real Postgres. Point TEST_DATABASE_URL at a server where the user
 * may create databases (CI uses a service container); each test file gets a fresh database.
 */
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:54329/postgres';

export interface TestDb {
  db: Database;
  url: string;
  drop(): Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const name = `ov_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const db = createDb(url.toString(), 5);
  await migrateToLatest(db);
  return {
    db,
    url: url.toString(),
    async drop() {
      await db.destroy();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      // Closed connections take a moment to go. Cutting one off would be an error in a random test.
      for (let i = 0; i < 40; i++) {
        const { rowCount } = await a.query('SELECT 1 FROM pg_stat_activity WHERE datname = $1', [name]);
        if (!rowCount) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

export async function testConfig(overrides: Record<string, string> = {}): Promise<Config> {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: 'unused',
    SECRET_KEY: 'test-secret-key-that-is-long-enough-123456',
    UPLOAD_DIR: await mkdtemp(join(tmpdir(), 'ov-uploads-')),
    JOBS_ENABLED: 'false',
    EBAY_ENV: 'sandbox',
    EBAY_CLIENT_ID: 'test-client-id',
    EBAY_CLIENT_SECRET: 'test-client-secret',
    EBAY_RUNAME: 'Test_User-TestApp-SBX-abcdef',
    ...overrides,
  });
}

export async function testServices(db: Database, fetchImpl: typeof fetch, overrides: Record<string, string> = {}): Promise<Services> {
  return createServices(await testConfig(overrides), db, fetchImpl);
}

export async function testApp(services: Services) {
  const built = await buildApp(services);
  await built.app.ready();
  return built;
}

// ---- fetch mock -----------------------------------------------------------------------------

export interface MockRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: string;
}

type Handler = (req: MockRequest) => Response | Promise<Response>;

/** A fetch stand-in that routes by a predicate and records every call. */
export class FetchMock {
  readonly calls: MockRequest[] = [];
  private readonly routes: { match: (r: MockRequest) => boolean; handler: Handler }[] = [];

  on(match: (r: MockRequest) => boolean, handler: Handler): this {
    this.routes.unshift({ match, handler });
    return this;
  }

  /** Trading API call by name. */
  trading(call: string, handler: (body: string) => string | Response): this {
    return this.on(
      (r) => r.url.pathname === '/ws/api.dll' && r.headers.get('x-ebay-api-call-name') === call,
      (r) => {
        const out = handler(r.body);
        return typeof out === 'string' ? new Response(out, { headers: { 'content-type': 'text/xml' } }) : out;
      },
    );
  }

  get fetch(): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const req: MockRequest = {
        url,
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' || init?.body instanceof URLSearchParams ? init.body.toString() : '',
      };
      this.calls.push(req);
      const route = this.routes.find((r) => r.match(req));
      if (!route) return new Response(`no mock for ${req.method} ${url}`, { status: 599 });
      return route.handler(req);
    }) as typeof fetch;
  }

  tradingCalls(call?: string): MockRequest[] {
    return this.calls.filter(
      (c) => c.url.pathname === '/ws/api.dll' && (!call || c.headers.get('x-ebay-api-call-name') === call),
    );
  }
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function tradingOk(call: string, inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><${call}Response xmlns="urn:ebay:apis:eBLBaseComponents"><Timestamp>2026-12-20T00:00:00.000Z</Timestamp><Ack>Success</Ack><Version>1487</Version>${inner}</${call}Response>`;
}

export function tradingError(call: string, code: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><${call}Response xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>${message}</ShortMessage><LongMessage>${message}</LongMessage><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors></${call}Response>`;
}

/** A GetItem/GetMyeBaySelling <Item> element. */
export function tradingItem(o: {
  id: string;
  title: string;
  price?: string;
  sku?: string;
  quantity?: number;
  sold?: number;
  status?: 'Active' | 'Completed' | 'Ended';
  listingType?: string;
  pictures?: string[];
  description?: string;
  brand?: string;
  size?: string;
}): string {
  return (
    `<Item><ItemID>${o.id}</ItemID><Title>${o.title}</Title>` +
    `<ListingType>${o.listingType ?? 'FixedPriceItem'}</ListingType>` +
    (o.sku ? `<SKU>${o.sku}</SKU>` : '') +
    `<Quantity>${o.quantity ?? 1}</Quantity>` +
    `<SellingStatus><CurrentPrice currencyID="USD">${o.price ?? '10.0'}</CurrentPrice><QuantitySold>${o.sold ?? 0}</QuantitySold><ListingStatus>${o.status ?? 'Active'}</ListingStatus></SellingStatus>` +
    `<ListingDetails><StartTime>2026-12-01T12:00:00.000Z</StartTime><ViewItemURL>https://sandbox.ebay.com/itm/${o.id}</ViewItemURL></ListingDetails>` +
    (o.description ? `<Description>${o.description}</Description>` : '') +
    `<ConditionDisplayName>Pre-owned</ConditionDisplayName>` +
    `<PrimaryCategory><CategoryName>Clothing, Shoes &amp; Accessories:Women:Women's Clothing:Coats</CategoryName></PrimaryCategory>` +
    `<PictureDetails>${(o.pictures ?? []).map((p) => `<PictureURL>${p}</PictureURL>`).join('')}</PictureDetails>` +
    `<ItemSpecifics>${o.brand ? `<NameValueList><Name>Brand</Name><Value>${o.brand}</Value></NameValueList>` : ''}${
      o.size ? `<NameValueList><Name>Size</Name><Value>${o.size}</Value></NameValueList>` : ''
    }</ItemSpecifics>` +
    `</Item>`
  );
}

/** Mock eBay token endpoint (both grant types). */
export function mockEbayToken(f: FetchMock, accessToken = 'access-1'): FetchMock {
  return f.on(
    (r) => r.url.pathname === '/identity/v1/oauth2/token',
    (r) => {
      const p = new URLSearchParams(r.body);
      if (p.get('grant_type') === 'authorization_code') {
        if (p.get('code') === 'bad') return json({ error: 'invalid_grant', error_description: 'code expired' }, 400);
        return json({
          access_token: accessToken,
          expires_in: 7200,
          refresh_token: 'refresh-1',
          refresh_token_expires_in: 47_304_000,
          token_type: 'User Access Token',
        });
      }
      return json({ access_token: `${accessToken}-refreshed`, expires_in: 7200, token_type: 'User Access Token' });
    },
  );
}

/** Insert a connected eBay account with valid tokens. */
export async function seedEbayAccount(s: Services, opts: { accessExpired?: boolean } = {}) {
  const now = Date.now();
  return s.db
    .insertInto('marketplace_account')
    .values({
      marketplace: 'ebay',
      label: 'eBay: seller1 (sandbox)',
      external_user_id: 'seller1',
      status: 'connected',
      credentials: s.sealer.seal({
        accessToken: 'access-1',
        accessTokenExpiresAt: new Date(now + (opts.accessExpired ? -1000 : 3600_000)).toISOString(),
        refreshToken: 'refresh-1',
        refreshTokenExpiresAt: new Date(now + 365 * 86_400_000).toISOString(),
        scopes: ['https://api.ebay.com/oauth/api_scope'],
      }),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** A worker that can do this on Facebook. */
export async function seedWorker(s: Services, jobTypes = ['import_listings', 'check_sales', 'delist']): Promise<string> {
  const { id } = await s.db
    .insertInto('worker')
    .values({ name: 'Browser', kind: 'browser', token_hash: randomBytes(8).toString('hex'), capabilities: JSON.stringify([{ marketplace: 'facebook', jobTypes }]) })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

export async function seedFacebookAccount(s: Services) {
  return s.db
    .insertInto('marketplace_account')
    .values({ marketplace: 'facebook', label: 'Facebook: Robin', status: 'connected' })
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** A picture with edges and shades. Another seed, another picture. */
export function picture(seed: number): Promise<Buffer> {
  let x = seed;
  const next = () => (x = (x * 48271) % 2147483647) / 2147483647;
  const boxes = Array.from({ length: 60 }, () => {
    const shade = Math.round(next() * 255);
    return `<rect x="${next() * 700}" y="${next() * 500}" width="${40 + next() * 200}" height="${40 + next() * 200}" fill="rgb(${shade},${shade},${shade})"/>`;
  });
  return sharp(Buffer.from(`<svg width="800" height="600"><rect width="800" height="600" fill="#ddd"/>${boxes.join('')}</svg>`)).jpeg({ quality: 92 }).toBuffer();
}
