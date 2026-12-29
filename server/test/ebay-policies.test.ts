import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { hashToken } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, json, mockEbayToken, seedEbayAccount, testApp, testServices, tradingOk } from './helpers.js';

let t: TestDb;
let mock: FetchMock;
let s: Services;
let app: FastifyInstance;
let ebay: string;

const API = '/sell/account/v1';
const details = (code: string, name: string, types: string[], more = '<ValidForSellingFlow>true</ValidForSellingFlow>') =>
  `<ShippingServiceDetails><Description>${name}</Description><ShippingService>${code}</ShippingService>${types.map((x) => `<ServiceType>${x}</ServiceType>`).join('')}<ShippingCarrier>${name.split(' ')[0]}</ShippingCarrier>${more}</ShippingServiceDetails>`;
const SERVICES =
  details('USPSParcel', 'USPS Ground Advantage', ['Flat', 'Calculated']) +
  details('UPSGround', 'UPS Ground', ['Flat', 'Calculated']) +
  details('OldMail', 'USPS Old Mail', ['Flat'], '') +
  details('USPSAbroad', 'USPS Abroad', ['Flat'], '<ValidForSellingFlow>true</ValidForSellingFlow><InternationalService>true</InternationalService>') +
  details('Pickup', 'Local Pickup', []);

beforeAll(async () => {
  t = await createTestDb();
  mock = new FetchMock();
  s = await testServices(t.db, mock.fetch);
  ({ app } = await testApp(s));
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + 3600_000) }).execute();
  ebay = (await seedEbayAccount(s)).id;
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(() => {
  mock.calls.length = 0;
  mockEbayToken(mock);
  mock.trading('GeteBayDetails', () => tradingOk('GeteBayDetails', SERVICES));
  mock.on((r) => r.url.pathname === `${API}/program/get_opted_in_programs`, () => json({ programs: [{ programType: 'SELLING_POLICY_MANAGEMENT' }] }));
  has({});
});

function has(o: { fulfillment?: object[]; payment?: object[]; return?: object[] }): void {
  for (const kind of ['fulfillment', 'payment', 'return'] as const) {
    mock.on((r) => r.method === 'GET' && r.url.pathname === `${API}/${kind}_policy`, () => json({ total: 0, [`${kind}Policies`]: o[kind] ?? [] }));
  }
}
const ask = (method: 'GET' | 'POST' | 'PUT', path = '', payload?: object) =>
  app.inject({ method, url: `/api/accounts/${ebay}/ebay-policies${path}`, headers: { authorization: 'Bearer ovs_user' }, ...(payload ? { payload } : {}) });
const sent = (method: string, path: string) => mock.calls.filter((c) => c.method === method && c.url.pathname === `${API}${path}`).map((c) => JSON.parse(c.body));

const DOMESTIC = { optionType: 'DOMESTIC', costType: 'FLAT_RATE', shippingServices: [{ sortOrder: 1, shippingCarrierCode: 'USPS', shippingServiceCode: 'USPSParcel', freeShipping: false, shippingCost: { value: '5.99', currency: 'USD' }, additionalShippingCost: { value: '1.00', currency: 'USD' } }] };
const ABROAD = { optionType: 'INTERNATIONAL', costType: 'CALCULATED', shippingServices: [{ shippingServiceCode: 'USPSAbroad', shipToLocations: { regionIncluded: [{ regionName: 'Worldwide' }] } }] };
const FLAT = { fulfillmentPolicyId: '7', name: 'Mine', marketplaceId: 'EBAY_US', categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }], handlingTime: { value: 3, unit: 'DAY' }, shippingOptions: [DOMESTIC, ABROAD], globalShipping: false };

describe('eBay policies', () => {
  it('shows what the policies say, and only offers to change what it understands', async () => {
    has({
      fulfillment: [
        FLAT,
        { ...FLAT, fulfillmentPolicyId: '8', name: 'Two ways', shippingOptions: [{ ...DOMESTIC, shippingServices: [...DOMESTIC.shippingServices, ...DOMESTIC.shippingServices] }] },
        { ...FLAT, fulfillmentPolicyId: '9', name: 'Fee', shippingOptions: [{ ...DOMESTIC, packageHandlingCost: { value: '2.0', currency: 'USD' } }] },
        { ...FLAT, fulfillmentPolicyId: '10', name: 'Slow', handlingTime: { value: 40, unit: 'DAY' } },
      ],
      payment: [{ paymentPolicyId: '3', name: 'Cars', categoryTypes: [{ name: 'MOTORS_VEHICLES' }], immediatePay: true }, { paymentPolicyId: '4', name: 'Now', immediatePay: true }],
      return: [
        { returnPolicyId: '5', name: '30', returnsAccepted: true, returnPeriod: { value: 30, unit: 'DAY' }, returnShippingCostPayer: 'BUYER' },
        { returnPolicyId: '6', name: 'Abroad', returnsAccepted: true, returnPeriod: { value: 30, unit: 'DAY' }, internationalOverride: { returnsAccepted: false } },
      ],
    });
    const res = (await ask('GET')).json();
    expect(res).toMatchObject({
      available: true,
      currency: 'USD',
      manageUrl: 'https://www.bizpolicy.sandbox.ebay.com/businesspolicy/manage',
      services: [
        { code: 'USPSParcel', name: 'USPS Ground Advantage', flat: true, calculated: true },
        { code: 'UPSGround', name: 'UPS Ground', flat: true, calculated: true },
      ],
    });
    expect(res.shipping).toEqual([
      { id: '7', name: 'Mine', shipping: { cost: 'flat', service: 'USPSParcel', priceCents: 599, handlingDays: 3 } },
      { id: '8', name: 'Two ways' },
      { id: '9', name: 'Fee' },
      { id: '10', name: 'Slow' },
    ]);
    expect(res.payment).toEqual([{ id: '3', name: 'Cars' }, { id: '4', name: 'Now', payment: { immediate: true } }]);
    expect(res.returns).toEqual([{ id: '5', name: '30', returns: { days: 30, paidBy: 'buyer' } }, { id: '6', name: 'Abroad' }]);
  });

  it('suggests common ones the seller lacks, under names that are free', async () => {
    has({
      fulfillment: [FLAT],
      payment: [{ paymentPolicyId: '4', name: 'Now', immediatePay: true }],
      return: [
        { returnPolicyId: '5', name: 'Any', returnsAccepted: true, returnPeriod: { value: 30, unit: 'DAY' }, returnShippingCostPayer: 'BUYER' },
        { returnPolicyId: '6', name: 'no returns', returnsAccepted: true, returnPeriod: { value: 60, unit: 'DAY' }, returnShippingCostPayer: 'BUYER' },
      ],
    });
    const { suggestions } = (await ask('GET')).json();
    const names = (list: { name: string }[]) => list.map((x) => x.name);
    expect(names(suggestions.shipping)).toEqual(['Free shipping, USPS Ground Advantage', 'Buyer pays by weight, USPS Ground Advantage', 'Buyer pays by weight, UPS Ground']);
    expect(suggestions.shipping[0].shipping).toEqual({ cost: 'free', service: 'USPSParcel', priceCents: null, handlingDays: 2 });
    expect(suggestions.payment).toEqual([]);
    expect(names(suggestions.returns)).toEqual(['30-day returns, free for buyers', 'No returns (2)']);
  });

  it("still lists the policies when eBay's shipping services don't come", async () => {
    s.ebay!.shippingServices['kept'] = null;
    mock.trading('GeteBayDetails', () => new Response('', { status: 503 }));
    has({ fulfillment: [FLAT] });
    expect((await ask('GET')).json()).toMatchObject({ shipping: [{ id: '7' }], services: [], suggestions: { shipping: [], payment: [{ name: 'Pay right away' }] } });
  });

  it('adds each kind', async () => {
    for (const kind of ['fulfillment', 'payment', 'return']) {
      mock.on((r) => r.method === 'POST' && r.url.pathname === `${API}/${kind}_policy`, () => json({ [`${kind}PolicyId`]: '70' }, 201));
    }
    const shipping = { cost: 'flat', service: 'UPSGround', priceCents: 1250, handlingDays: 1 };
    expect((await ask('POST', '', { name: ' Flat ', shipping })).json()).toEqual({ id: '70', name: 'Flat', shipping });
    await ask('POST', '', { name: 'Free', shipping: { ...shipping, cost: 'free', priceCents: null } });
    await ask('POST', '', { name: 'By weight', shipping: { ...shipping, cost: 'calculated', priceCents: null } });
    const base = { marketplaceId: 'EBAY_US', categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES' }] };
    const service = { shippingServiceCode: 'UPSGround', shippingCarrierCode: 'UPS' };
    const handlingTime = { value: 1, unit: 'DAY' };
    expect(sent('POST', '/fulfillment_policy')).toEqual([
      { ...base, name: 'Flat', handlingTime, shippingOptions: [{ optionType: 'DOMESTIC', costType: 'FLAT_RATE', shippingServices: [{ ...service, freeShipping: false, shippingCost: { value: '12.50', currency: 'USD' } }] }] },
      { ...base, name: 'Free', handlingTime, shippingOptions: [{ optionType: 'DOMESTIC', costType: 'FLAT_RATE', shippingServices: [{ ...service, freeShipping: true }] }] },
      { ...base, name: 'By weight', handlingTime, shippingOptions: [{ optionType: 'DOMESTIC', costType: 'CALCULATED', shippingServices: [{ ...service, freeShipping: false }] }] },
    ]);
    await ask('POST', '', { name: 'Pay', payment: { immediate: true } });
    expect(sent('POST', '/payment_policy')).toEqual([{ ...base, name: 'Pay', immediatePay: true }]);
    await ask('POST', '', { name: '30', returns: { days: 30, paidBy: 'seller' } });
    await ask('POST', '', { name: 'No', returns: { days: 0, paidBy: 'buyer' } });
    expect(sent('POST', '/return_policy')).toEqual([
      { ...base, name: '30', returnsAccepted: true, returnPeriod: { value: 30, unit: 'DAY' }, returnShippingCostPayer: 'SELLER' },
      { ...base, name: 'No', returnsAccepted: false },
    ]);
    expect(sent('POST', '/program/opt_in')).toEqual([]);
  });

  it('keeps everything it does not ask about when it changes one', async () => {
    mock.on((r) => r.url.pathname === `${API}/fulfillment_policy/7`, (r) => json(r.method === 'GET' ? { ...FLAT, warnings: [] } : {}));
    const shipping = { cost: 'flat', service: 'USPSParcel', priceCents: 599, handlingDays: 3 };
    const change = (now: object, before = shipping) => ask('PUT', '/7', { before: { name: 'Mine', shipping: before }, after: { name: 'Other', shipping: { ...shipping, ...now } } });
    expect((await change({ handlingDays: 1 })).json()).toMatchObject({ id: '7', name: 'Mine', shipping: { handlingDays: 1 } });
    await change({ priceCents: 700 });
    await change({ priceCents: 50 });
    await change({ cost: 'free', priceCents: null, service: 'UPSGround' });
    const kept = { name: 'Mine', marketplaceId: 'EBAY_US', categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES' }], globalShipping: false };
    const [service] = DOMESTIC.shippingServices;
    const { additionalShippingCost: _, ...single } = service!;
    const { shippingCost: __, ...free } = single;
    const option = (x: object) => [{ ...DOMESTIC, shippingServices: [x] }, ABROAD];
    expect(sent('PUT', '/fulfillment_policy/7')).toEqual([
      { ...kept, handlingTime: { value: 1, unit: 'DAY' }, shippingOptions: option(service!) },
      { ...kept, handlingTime: { value: 3, unit: 'DAY' }, shippingOptions: option({ ...service!, shippingCost: { value: '7.00', currency: 'USD' } }) },
      { ...kept, handlingTime: { value: 3, unit: 'DAY' }, shippingOptions: option({ ...service!, shippingCost: { value: '0.50', currency: 'USD' }, additionalShippingCost: { value: '0.50', currency: 'USD' } }) },
      { ...kept, handlingTime: { value: 3, unit: 'DAY' }, shippingOptions: option({ ...free, freeShipping: true, shippingServiceCode: 'UPSGround', shippingCarrierCode: 'UPS' }) },
    ]);
    // Someone else got there first.
    const late = await change({ handlingDays: 1 }, { ...shipping, priceCents: 499 });
    expect(late.statusCode).toBe(409);
    expect(sent('PUT', '/fulfillment_policy/7')).toHaveLength(4);
  });

  it('leaves alone what it does not understand', async () => {
    mock.on((r) => r.url.pathname === `${API}/return_policy/6`, () => json({ returnPolicyId: '6', name: 'Abroad', returnsAccepted: true, internationalOverride: { returnsAccepted: false } }));
    const res = await ask('PUT', '/6', { before: { name: 'x' }, after: { name: 'x', returns: { days: 30, paidBy: 'buyer' } } });
    expect(res.statusCode).toBe(424);
    expect(res.json().message ?? res.json().error).toContain('Change it on eBay');
    expect(sent('PUT', '/return_policy/6')).toEqual([]);
  });

  it('switches business policies on for a seller without them', async () => {
    mock.on((r) => r.method === 'GET' && /_policy$/.test(r.url.pathname), () => json({ errors: [{ errorId: 20403, message: 'The seller is not BP opted in.' }] }, 400));
    expect((await ask('GET')).json()).toMatchObject({ available: false, shipping: [], suggestions: { returns: [{}, {}, {}] }, manageUrl: expect.stringContaining('policyoptin') });

    mock.on((r) => r.url.pathname.endsWith('/get_opted_in_programs'), () => json({ programs: [] }));
    mock.on((r) => r.url.pathname.endsWith('/opt_in'), () => new Response('{}'));
    mock.on((r) => r.method === 'POST' && r.url.pathname === `${API}/payment_policy`, () => json({ errors: [{ errorId: 20403, message: 'Not yet' }] }, 400));
    const res = await ask('POST', '', { name: 'Pay', payment: { immediate: true } });
    expect(sent('POST', '/program/opt_in')).toEqual([{ programType: 'SELLING_POLICY_MANAGEMENT' }]);
    expect(res.statusCode).toBe(424);
    expect(res.body).toContain('up to a day');
  });

  it("passes on eBay's reason, and refuses what makes no sense", async () => {
    mock.on((r) => r.method === 'POST' && r.url.pathname === `${API}/payment_policy`, () => json({ errors: [{ errorId: 20400, message: 'Invalid', longMessage: 'The name is taken.' }] }, 400));
    const res = await ask('POST', '', { name: 'Pay', payment: { immediate: true } });
    expect(res.statusCode).toBe(424);
    expect(res.body).toContain('eBay: The name is taken.');
    expect((await ask('POST', '', { name: 'Nothing' })).statusCode).toBe(400);
    expect((await ask('POST', '', { name: 'Two', payment: { immediate: true }, returns: { days: 30, paidBy: 'buyer' } })).statusCode).toBe(400);
    expect((await ask('POST', '', { name: 'Flat', shipping: { cost: 'flat', service: 'UPSGround', priceCents: null, handlingDays: 1 } })).statusCode).toBe(400);
  });
});
