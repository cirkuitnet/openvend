import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import type { Account } from '../src/db/schema.js';
import { deletionChallengeResponse } from '../src/routes/ebay.js';
import { EbayAdapter } from '../src/marketplaces/ebay/adapter.js';
import { parseXml } from '../src/marketplaces/ebay/client.js';
import { mapItem, mapOrder, toCents } from '../src/marketplaces/ebay/mapping.js';
import { authorizeUrl, parsePastedAuthResponse } from '../src/marketplaces/ebay/oauth.js';
import type { EbayCredentials } from '../src/marketplaces/ebay/oauth.js';
import {
  FetchMock,
  type TestDb,
  createTestDb,
  json,
  mockEbayToken,
  seedEbayAccount,
  testServices,
  tradingError,
  tradingItem,
  tradingOk,
} from './helpers.js';

describe('eBay mapping', () => {
  it('converts decimal strings to cents exactly', () => {
    expect(toCents('12.5')).toBe(1250);
    expect(toCents('0.1')).toBe(10);
    expect(toCents('19.99')).toBe(1999);
    expect(toCents('1200')).toBe(120000);
    expect(toCents('2.675')).toBe(268);
    expect(toCents('abc')).toBeUndefined();
  });

  it('maps a GetItem response, keeping big item ids as strings', () => {
    const xml = tradingOk(
      'GetItem',
      tradingItem({
        id: '110551234567890123',
        title: 'Patagonia Better Sweater',
        price: '45.0',
        sku: 'ov-1',
        quantity: 3,
        sold: 1,
        pictures: ['https://i.ebayimg.com/a.jpg', 'https://i.ebayimg.com/b.jpg'],
        brand: 'Patagonia',
        size: 'M',
        description: '&lt;p&gt;Warm&lt;/p&gt;',
      }),
    );
    const item = (parseXml(xml).GetItemResponse as { Item: never }).Item;
    const l = mapItem(item, { currency: 'USD', viewItemUrl: (i) => `https://x/${i}` })!;
    expect(l).toMatchObject({
      externalId: '110551234567890123',
      title: 'Patagonia Better Sweater',
      status: 'active',
      price: { amountCents: 4500, currency: 'USD' },
      quantity: 2,
      sku: 'ov-1',
      brand: 'Patagonia',
      size: 'M',
      condition: 'Pre-owned',
      category: "Clothing, Shoes & Accessories:Women:Women's Clothing:Coats",
      photoUrls: ['https://i.ebayimg.com/a.jpg', 'https://i.ebayimg.com/b.jpg'],
      url: 'https://sandbox.ebay.com/itm/110551234567890123',
      description: '<p>Warm</p>',
      extra: { listingType: 'FixedPriceItem' },
    });
  });

  it('maps listing status: completed with a sale is sold, without is ended', () => {
    const parse = (status: 'Active' | 'Completed' | 'Ended', sold: number) =>
      mapItem((parseXml(tradingOk('GetItem', tradingItem({ id: '1', title: 't', status, sold }))).GetItemResponse as { Item: never }).Item, {
        currency: 'USD',
        viewItemUrl: (i) => i,
      })!.status;
    expect(parse('Active', 0)).toBe('active');
    expect(parse('Active', 1)).toBe('sold');
    expect(parse('Completed', 1)).toBe('sold');
    expect(parse('Ended', 0)).toBe('ended');
  });

  it('maps orders to sales without any buyer data', () => {
    const sales = mapOrder(
      {
        orderId: '12-34567-89012',
        creationDate: '2026-12-19T15:04:05.000Z',
        cancelStatus: { cancelState: 'NONE_REQUESTED' },
        lineItems: [{ lineItemId: '100', legacyItemId: '1105', sku: 'ov-1', quantity: 1, lineItemCost: { value: '45.00', currency: 'USD' } }],
        // Fields OpenVend must ignore:
        ...({ buyer: { username: 'buyer_x', taxAddress: { postalCode: '46201' } } } as object),
      },
      'USD',
    );
    expect(sales).toEqual([
      {
        externalListingId: '1105',
        orderId: '12-34567-89012',
        lineId: '100',
        quantity: 1,
        soldAt: '2026-12-19T15:04:05.000Z',
        cancelled: false,
        awaitingPayment: false,
        price: { amountCents: 4500, currency: 'USD' },
        sku: 'ov-1',
      },
    ]);
    expect(JSON.stringify(sales)).not.toContain('buyer');
  });

  it('marks an order the buyer has not paid for', () => {
    const order = { orderId: 'o', creationDate: '2026-12-19T15:04:05.000Z', lineItems: [{ lineItemId: '1', legacyItemId: '2' }] };
    expect(mapOrder({ ...order, orderPaymentStatus: 'PENDING' }, 'USD')[0]?.awaitingPayment).toBe(true);
    expect(mapOrder({ ...order, orderPaymentStatus: 'FAILED' }, 'USD')[0]?.awaitingPayment).toBe(true);
    expect(mapOrder({ ...order, orderPaymentStatus: 'PAID' }, 'USD')[0]?.awaitingPayment).toBe(false);
    expect(mapOrder(order, 'USD')[0]?.awaitingPayment).toBe(false);
  });
});

describe('eBay OAuth helpers', () => {
  const cfg = {
    env: 'sandbox' as const,
    clientId: 'cid',
    clientSecret: 'sec',
    ruName: 'Ru-Name',
    siteId: 0,
    currency: 'USD',
    deletion: null,
  };

  it('builds the consent URL with the RuName as redirect_uri and all scopes', () => {
    const u = new URL(authorizeUrl(cfg, 'st8'));
    expect(u.origin).toBe('https://auth.sandbox.ebay.com');
    expect(u.searchParams.get('redirect_uri')).toBe('Ru-Name');
    expect(u.searchParams.get('state')).toBe('st8');
    expect(u.searchParams.get('scope')!.split(' ')).toContain('https://api.ebay.com/oauth/api_scope/sell.fulfillment');
  });

  it('parses a pasted success-page URL or a bare code', () => {
    expect(
      parsePastedAuthResponse('https://auth2.ebay.com/oauth2/ThirdPartyAuthSucessFailure?isAuthSuccessful=true&code=v%5E1.1%23i&state=abc&expires_in=299'),
    ).toEqual({ code: 'v^1.1#i', state: 'abc' });
    expect(parsePastedAuthResponse(' v%5E1.1%23i ')).toEqual({ code: 'v^1.1#i', state: null });
    expect(parsePastedAuthResponse('https://example.com/?nope=1')).toBeNull();
  });

  it('answers the account deletion challenge per eBay spec', () => {
    // Independently computed: sha256("abc" + "token" + "https://x/y")
    expect(deletionChallengeResponse('abc', 'token', 'https://x/y')).toBe('7e2ed656d942fe9c1fa992657286852834f8237ac43404e2d6f1126812548ecf');
  });
});

describe('EbayAdapter', () => {
  let t: TestDb;
  let s: Services;
  let f: FetchMock;
  let account: Account;
  let adapter: EbayAdapter;

  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(() => t.drop());
  beforeEach(async () => {
    await t.db.deleteFrom('marketplace_account').execute();
    f = mockEbayToken(new FetchMock());
    s = await testServices(t.db, f.fetch);
    account = await seedEbayAccount(s);
    adapter = s.ebay!;
  });

  it('imports every page and fetches details only for listings it has not seen', async () => {
    f.trading('GetMyeBaySelling', (body) => {
      const page = /<PageNumber>(\d+)<\/PageNumber>/.exec(body)![1];
      const items =
        page === '1'
          ? tradingItem({ id: '1001', title: 'Known coat' }) + tradingItem({ id: '1002', title: 'New lamp' })
          : tradingItem({ id: '1003', title: 'New vase' });
      return tradingOk(
        'GetMyeBaySelling',
        `<ActiveList><ItemArray>${items}</ItemArray><PaginationResult><TotalNumberOfPages>2</TotalNumberOfPages><TotalNumberOfEntries>3</TotalNumberOfEntries></PaginationResult></ActiveList>`,
      );
    });
    f.trading('GetItem', (body) => {
      const id = /<ItemID>(\d+)<\/ItemID>/.exec(body)![1]!;
      return tradingOk('GetItem', tradingItem({ id, title: `Full ${id}`, pictures: [`https://i.ebayimg.com/${id}.jpg`] }));
    });

    const ctx = await adapter.context(account);
    const r = await adapter.importListings(ctx, { accountId: account.id, knownExternalIds: ['1001'] });
    expect(r.complete).toBe(true);
    expect(r.listings.map((l) => [l.externalId, l.title])).toEqual([
      ['1001', 'Known coat'],
      ['1002', 'Full 1002'],
      ['1003', 'Full 1003'],
    ]);
    expect(f.tradingCalls('GetItem')).toHaveLength(2);
    const call = f.tradingCalls('GetMyeBaySelling')[0]!;
    expect(call.headers.get('x-ebay-api-iaf-token')).toBe('access-1');
    expect(call.headers.get('x-ebay-api-siteid')).toBe('0');
  });

  it('handles an account with no active listings', async () => {
    f.trading('GetMyeBaySelling', () => tradingOk('GetMyeBaySelling', ''));
    const r = await adapter.importListings(await adapter.context(account), { accountId: account.id, knownExternalIds: [] });
    expect(r).toEqual({ listings: [], complete: true });
  });

  it('reads orders page by page since the given time', async () => {
    f.on(
      (r) => r.url.pathname === '/sell/fulfillment/v1/order',
      (r) => {
        const offset = Number(r.url.searchParams.get('offset'));
        const order = (n: number) => ({
          orderId: `o${n}`,
          creationDate: '2026-12-19T10:00:00.000Z',
          lineItems: [{ lineItemId: `l${n}`, legacyItemId: `${1000 + n}`, quantity: 1, lineItemCost: { value: '5.00', currency: 'USD' } }],
        });
        return json(offset === 0 ? { total: 3, orders: [order(1), order(2)] } : { total: 3, orders: [order(3)] });
      },
    );
    const r = await adapter.checkSales(await adapter.context(account), {
      accountId: account.id,
      since: '2026-12-18T00:00:00.000Z',
      activeExternalIds: [],
    });
    expect(r.sales!.map((x) => x.orderId)).toEqual(['o1', 'o2', 'o3']);
    const first = f.calls.find((c) => c.url.pathname === '/sell/fulfillment/v1/order')!;
    expect(first.url.searchParams.get('filter')).toBe('lastmodifieddate:[2026-12-18T00:00:00.000Z..]');
    expect(first.headers.get('authorization')).toBe('Bearer access-1');
  });

  it('ends a fixed-price listing with EndFixedPriceItem', async () => {
    f.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '1001', title: 'Coat' })));
    f.trading('EndFixedPriceItem', () => tradingOk('EndFixedPriceItem', '<ItemID>1001</ItemID><EndTime>2026-12-20T00:00:00.000Z</EndTime>'));
    const r = await adapter.delist(await adapter.context(account), {
      accountId: account.id,
      listingId: '00000000-0000-4000-8000-000000000001',
      externalId: '1001',
      reason: 'sold_elsewhere',
    });
    expect(r).toEqual({ outcome: 'ended' });
    expect(f.tradingCalls('EndFixedPriceItem')[0]!.body).toContain('<EndingReason>NotAvailable</EndingReason>');
  });

  it('reports a double sale instead of ending a listing that already sold', async () => {
    f.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '1001', title: 'Coat', status: 'Completed', sold: 1 })));
    const r = await adapter.delist(await adapter.context(account), {
      accountId: account.id,
      listingId: '00000000-0000-4000-8000-000000000001',
      externalId: '1001',
      reason: 'sold_elsewhere',
    });
    expect(r.outcome).toBe('sold');
    expect(f.tradingCalls('EndFixedPriceItem')).toHaveLength(0);
  });

  it('treats "already closed" and deleted items as already ended', async () => {
    f.trading('GetItem', () => tradingOk('GetItem', tradingItem({ id: '1001', title: 'Coat', listingType: 'Chinese' })));
    f.trading('EndItem', () => tradingError('EndItem', '1047', 'The auction has already been closed.'));
    const ctx = await adapter.context(account);
    const payload = { accountId: account.id, listingId: '00000000-0000-4000-8000-000000000001', externalId: '1001', reason: 'manual' as const };
    expect(await adapter.delist(ctx, payload)).toEqual({ outcome: 'already_ended' });

    f.trading('GetItem', () => tradingError('GetItem', '17', 'This item cannot be accessed.'));
    expect((await adapter.delist(ctx, payload)).outcome).toBe('already_ended');
  });

  it('refreshes an expired access token first and stores the new one sealed', async () => {
    await t.db.deleteFrom('marketplace_account').execute();
    const expired = await seedEbayAccount(s, { accessExpired: true });
    f.trading('GetMyeBaySelling', () => tradingOk('GetMyeBaySelling', ''));
    await adapter.importListings(await adapter.context(expired), { accountId: expired.id, knownExternalIds: [] });
    const tokenCall = f.calls.find((c) => c.url.pathname === '/identity/v1/oauth2/token')!;
    expect(new URLSearchParams(tokenCall.body).get('grant_type')).toBe('refresh_token');
    expect(tokenCall.headers.get('authorization')).toBe(`Basic ${Buffer.from('test-client-id:test-client-secret').toString('base64')}`);
    expect(f.tradingCalls()[0]!.headers.get('x-ebay-api-iaf-token')).toBe('access-1-refreshed');
    const stored = await t.db.selectFrom('marketplace_account').select('credentials').where('id', '=', expired.id).executeTakeFirstOrThrow();
    expect(s.sealer.open<EbayCredentials>(stored.credentials!).accessToken).toBe('access-1-refreshed');
    expect(stored.credentials!.toString('utf8')).not.toContain('access-1');
  });

  it('maps a rejected token to auth_required after one refresh attempt', async () => {
    f.trading('GetMyeBaySelling', () => tradingError('GetMyeBaySelling', '931', 'Auth token is invalid.'));
    await expect(
      adapter.importListings(await adapter.context(account), { accountId: account.id, knownExternalIds: [] }),
    ).rejects.toMatchObject({ code: 'auth_required' });
    expect(f.tradingCalls('GetMyeBaySelling')).toHaveLength(2);
  });

  it('maps call limits and 5xx to retryable codes', async () => {
    f.trading('GetMyeBaySelling', () => tradingError('GetMyeBaySelling', '518', 'Call usage limit has been reached.'));
    const ctx = await adapter.context(account);
    await expect(adapter.importListings(ctx, { accountId: account.id, knownExternalIds: [] })).rejects.toMatchObject({ code: 'rate_limited' });
    f.on((r) => r.url.pathname === '/sell/fulfillment/v1/order', () => new Response('oops', { status: 503 }));
    await expect(
      adapter.checkSales(ctx, { accountId: account.id, since: new Date().toISOString(), activeExternalIds: [] }),
    ).rejects.toMatchObject({ code: 'transient' });
  });
});
