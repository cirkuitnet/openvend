import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { setupCode } from '../src/lib/setup-code.js';
import { FetchMock, type TestDb, createTestDb, mockEbayToken, seedFacebookAccount, testApp, testServices, tradingOk } from './helpers.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let f: FetchMock;
let token: string;
const auth = () => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  t = await createTestDb();
  f = mockEbayToken(new FetchMock());
  f.trading('GetUser', () => tradingOk('GetUser', '<User><UserID>robin_thrifts</UserID></User>'));
  s = await testServices(t.db, f.fetch, {
    EBAY_DELETION_VERIFICATION_TOKEN: 'v'.repeat(40),
    EBAY_DELETION_ENDPOINT: 'https://openvend.example.com/api/marketplaces/ebay/account-deletion',
  });
  ({ app } = await testApp(s));
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

describe('auth', () => {
  it('sets up the first admin once, then logs in', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/auth/status' })).json()).toEqual({ setupRequired: true, dev: false, provider: null });
    for (const code of ['', 'AAAA-AAAA']) {
      const refused = await app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { setupCode: code, email: 'intruder@example.com', name: 'I', password: 'correct horse battery' },
      });
      expect(refused.statusCode).toBe(403);
    }
    const setup = await app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { setupCode: ` ${setupCode(s.config.SECRET_KEY).toLowerCase().replace('-', ' ')}`, email: 'Joe@example.com', name: 'Joe', password: 'correct horse battery' },
    });
    expect(setup.statusCode).toBe(200);
    expect(setup.headers['set-cookie']).toContain('HttpOnly');
    const again = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { setupCode: setupCode(s.config.SECRET_KEY), email: 'x@example.com', name: 'X', password: 'correct horse battery' } });
    expect(again.statusCode).toBe(409);

    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'joe@example.com', password: 'wrong password!' } })).statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'joe@example.com', password: 'correct horse battery' } });
    token = login.json().token;
    expect(token).toMatch(/^ovs_/);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth() })).json()).toMatchObject({ name: 'Joe', isAdmin: true });
  });

  it('accepts the session cookie too, and rejects anonymous calls', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/items' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/items', headers: { cookie: `ov_session=${token}` } })).statusCode).toBe(200);
  });

  it('serves the OpenAPI spec', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/api/docs/json' })).json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(Object.keys(spec.paths)).toContain('/api/worker/jobs/claim');
    // The app's client is generated from this: every operation needs a unique name.
    const visible = Object.values(spec.paths).flatMap((p) => Object.values(p as Record<string, { operationId?: string }>));
    const ids = visible.map((o) => o.operationId);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(spec.components.schemas)).toContain('ItemDetail');
    expect(Object.keys(spec.components.schemas)).not.toContain('ItemDetailInput');
  });
});

describe('users', () => {
  const call = (method: 'POST' | 'PATCH' | 'DELETE' | 'GET', url: string, payload?: object, as = token) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${as}` }, ...(payload ? { payload } : {}) });
  const login = async (email: string, password: string) =>
    (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } })).json().token as string;

  it('manages household users, and always keeps an admin', async () => {
    const me = (await call('GET', '/api/auth/me')).json();
    const robin = (await call('POST', '/api/users', { email: 'robin@example.com', name: 'Robin', password: 'first password' })).json();
    expect(robin).toMatchObject({ name: 'Robin', isAdmin: false });
    const hers = await login('robin@example.com', 'first password');
    expect((await call('GET', '/api/users', undefined, hers)).statusCode).toBe(403);
    expect((await call('PATCH', `/api/users/${robin.id}`, { isAdmin: true }, hers)).statusCode).toBe(403);

    // The only admin can't step down or be removed.
    expect((await call('PATCH', `/api/users/${me.id}`, { isAdmin: false })).statusCode).toBe(409);
    expect((await call('DELETE', `/api/users/${me.id}`)).statusCode).toBe(409);

    // A reset password signs her out.
    expect((await call('PATCH', `/api/users/${robin.id}`, { password: 'second password', name: 'Em' })).json().name).toBe('Em');
    expect((await call('GET', '/api/auth/me', undefined, hers)).statusCode).toBe(401);
    const again = await login('robin@example.com', 'second password');
    expect(again).toMatch(/^ovs_/);

    expect((await call('DELETE', `/api/users/${robin.id}`)).statusCode).toBe(200);
    expect((await call('GET', '/api/auth/me', undefined, again)).statusCode).toBe(401);
    expect((await call('DELETE', `/api/users/${robin.id}`)).statusCode).toBe(404);
  });

  it('changes your own password and signs out other devices only', async () => {
    const other = await login('joe@example.com', 'correct horse battery');
    expect((await call('POST', '/api/auth/password', { currentPassword: 'nope', newPassword: 'staple staple staple' })).statusCode).toBe(403);
    expect((await call('POST', '/api/auth/password', { currentPassword: 'correct horse battery', newPassword: 'staple staple staple' })).statusCode).toBe(200);
    expect((await call('GET', '/api/auth/me')).statusCode).toBe(200);
    expect((await call('GET', '/api/auth/me', undefined, other)).statusCode).toBe(401);
    expect(await login('joe@example.com', 'staple staple staple')).toMatch(/^ovs_/);
  });
});

describe('items', () => {
  let itemId: string;

  it('creates, lists, searches, updates', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/items',
      headers: auth(),
      payload: { title: 'Pendleton wool blanket', priceCents: 6500, costCents: 800, brand: 'Pendleton', sku: 'OV-100' },
    });
    expect(created.statusCode).toBe(200);
    itemId = created.json().id;
    expect(created.json()).toMatchObject({ title: 'Pendleton wool blanket', status: 'active', quantity: 1, currency: 'USD' });

    const list = (await app.inject({ method: 'GET', url: '/api/items?q=pendleton', headers: auth() })).json();
    expect(list.total).toBe(1);
    expect((await app.inject({ method: 'GET', url: '/api/items?q=nothing', headers: auth() })).json().total).toBe(0);
    expect((await app.inject({ method: 'GET', url: '/api/items?pending=true', headers: auth() })).json().total).toBe(0);
    expect((await app.inject({ method: 'GET', url: '/api/items?pending=false', headers: auth() })).json().total).toBe(1);

    const patched = await app.inject({ method: 'PATCH', url: `/api/items/${itemId}`, headers: auth(), payload: { priceCents: 6000 } });
    expect(patched.json().priceCents).toBe(6000);

    const dup = await app.inject({ method: 'POST', url: '/api/items', headers: auth(), payload: { title: 'Other', sku: 'ov-100' } });
    expect(dup.statusCode).toBe(409);
    const bad = await app.inject({ method: 'POST', url: '/api/items', headers: auth(), payload: { priceCents: -1 } });
    expect(bad.statusCode).toBe(400);
  });

  it('uploads and serves photos', async () => {
    const boundary = '----ovtest';
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
      jpeg,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await app.inject({
      method: 'POST',
      url: `/api/items/${itemId}/photos`,
      headers: { ...auth(), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(up.statusCode).toBe(200);
    const [photo] = up.json();
    expect(photo).toMatchObject({ position: 0, bytes: 7, contentType: 'image/jpeg' });
    const file = await app.inject({ method: 'GET', url: photo.url, headers: auth() });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(jpeg)).toBe(true);
    const detail = (await app.inject({ method: 'GET', url: `/api/items/${itemId}`, headers: auth() })).json();
    expect(detail.photos).toHaveLength(1);
    const list = (await app.inject({ method: 'GET', url: '/api/items', headers: auth() })).json();
    expect(list.items[0].coverPhotoUrl).toBe(photo.url);
  });

  it('tags items, filters by tag, and renames or deletes a tag everywhere', async () => {
    const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
      const r = await app.inject({ method, url, headers: auth(), ...(payload ? { payload } : {}) });
      return { status: r.statusCode, body: r.json() };
    };
    const hat = (await call('POST', '/api/items', { title: 'Hat', tags: ['Shelf 3', 'wool', ' WOOL '] })).body;
    expect(hat.tags).toEqual(['Shelf 3', expect.stringMatching(/^wool$/i)]);
    // Another case is the same tag, and the first spelling stays.
    expect((await call('PATCH', `/api/items/${itemId}`, { tags: ['shelf 3', 'Älv'] })).body.tags).toEqual(['Shelf 3', 'Älv']);
    // An app that doesn't know about tags leaves them alone.
    expect((await call('PATCH', `/api/items/${itemId}`, { notes: 'x' })).body.tags).toEqual(['Shelf 3', 'Älv']);
    expect((await call('GET', `/api/items/${itemId}`)).body.tags).toEqual(['Shelf 3', 'Älv']);

    const titles = async (query: string) =>
      (await call('GET', `/api/items?${query}`)).body.items.map((i: { title: string }) => i.title).sort();
    expect(await titles('tag=SHELF%203')).toEqual(['Hat', 'Pendleton wool blanket']);
    expect(await titles('tag=shelf')).toEqual([]);
    expect(await titles('tag=shelf%203&q=hat')).toEqual(['Hat']);
    expect(await titles('q=shelf')).toEqual(['Hat', 'Pendleton wool blanket']);

    const tags = (await call('GET', '/api/tags')).body as { id: string; name: string; itemCount: number }[];
    expect(tags.find((t) => t.name === 'Shelf 3')?.itemCount).toBe(2);
    const shelf = tags.find((t) => t.name === 'Shelf 3')!;
    const taken = await call('PATCH', `/api/tags/${shelf.id}`, { name: 'Wool' });
    expect(taken.status).toBe(409);
    expect(taken.body.message).toMatch(/already a tag called "wool"/i);
    expect((await call('PATCH', `/api/tags/${shelf.id}`, { name: 'shelf 3' })).status).toBe(200);
    expect((await call('GET', `/api/items/${hat.id}`)).body.tags).toContain('shelf 3');

    expect((await call('DELETE', `/api/tags/${shelf.id}`)).status).toBe(200);
    expect((await call('DELETE', `/api/tags/${shelf.id}`)).status).toBe(404);
    expect((await call('GET', `/api/items/${itemId}`)).body.tags).toEqual(['Älv']);
    expect((await call('PATCH', `/api/items/${itemId}`, { tags: [] })).body.tags).toEqual([]);
    expect((await call('PATCH', `/api/items/${itemId}`, { tags: ['  '] })).status).toBe(400);
    expect((await call('DELETE', `/api/items/${hat.id}`)).status).toBe(200);
  });

  it('marks sold by hand', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/items/${itemId}/sold`, headers: auth(), payload: { priceCents: 6000 } });
    expect(r.json()).toEqual({ itemSoldOut: true, delistJobs: 0 });
    const detail = (await app.inject({ method: 'GET', url: `/api/items/${itemId}`, headers: auth() })).json();
    expect(detail.status).toBe('sold');
    expect(detail.sales[0]).toMatchObject({ source: 'manual', priceCents: 6000 });
  });
});

describe('worker protocol', () => {
  let workerToken: string;
  const w = () => ({ authorization: `Bearer ${workerToken}` });

  it('registers a worker (admin) and shows the token once', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/workers', headers: auth(), payload: { name: 'home-vm', kind: 'browser' } });
    workerToken = r.json().token;
    expect(workerToken).toMatch(/^ovw_/);
    expect(JSON.stringify((await app.inject({ method: 'GET', url: '/api/workers', headers: auth() })).json())).not.toContain(workerToken);
    // Session tokens are not worker tokens and vice versa.
    expect((await app.inject({ method: 'GET', url: '/api/worker/me', headers: auth() })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/items', headers: w() })).statusCode).toBe(401);
  });

  it('claims, imports and completes a Facebook job end to end', async () => {
    const fb = await seedFacebookAccount(s);
    const caps = { capabilities: [{ marketplace: 'facebook', jobTypes: ['import_listings', 'check_sales', 'delist'] }] };
    expect((await app.inject({ method: 'POST', url: '/api/worker/jobs/claim', headers: w(), payload: caps })).statusCode).toBe(204);

    const queued = await app.inject({ method: 'POST', url: `/api/accounts/${fb.id}/import`, headers: auth() });
    expect(queued.json()).toMatchObject({ type: 'import_listings', executor: 'worker', status: 'queued' });

    const claim = await app.inject({ method: 'POST', url: '/api/worker/jobs/claim', headers: w(), payload: caps });
    expect(claim.statusCode).toBe(200);
    const job = claim.json();
    expect(job).toMatchObject({ type: 'import_listings', marketplace: 'facebook', accountId: fb.id, attempt: 1, payload: { knownExternalIds: [] } });

    const hb = await app.inject({ method: 'POST', url: `/api/worker/jobs/${job.id}/heartbeat`, headers: w(), payload: {} });
    expect(hb.statusCode).toBe(200);

    const done = await app.inject({
      method: 'POST',
      url: `/api/worker/jobs/${job.id}/complete`,
      headers: w(),
      payload: {
        result: {
          complete: true,
          listings: [
            { externalId: '771', status: 'active', title: 'Pendleton wool blanket', price: { amountCents: 6500, currency: 'USD' } },
            { externalId: '772', status: 'active', title: 'Fiesta ware pitcher turquoise', price: { amountCents: 3000, currency: 'USD' } },
          ],
        },
      },
    });
    expect(done.statusCode).toBe(200);
    // Completing twice: the lease is gone.
    expect((await app.inject({ method: 'POST', url: `/api/worker/jobs/${job.id}/complete`, headers: w(), payload: { result: {} } })).statusCode).toBe(409);

    // The blanket looks like the (sold) item; sold items are not fuzzy candidates, so both are new.
    const listings = (await app.inject({ method: 'GET', url: `/api/listings?accountId=${fb.id}`, headers: auth() })).json();
    expect(listings.total).toBe(2);
    const runs = (await app.inject({ method: 'GET', url: `/api/accounts/${fb.id}/imports`, headers: auth() })).json();
    expect(runs[0].stats).toMatchObject({ seen: 2, createdItems: 2 });
  });

  it('fails a job with a malformed result instead of leaving it hanging', async () => {
    const fb = (await t.db.selectFrom('marketplace_account').select('id').where('marketplace', '=', 'facebook').executeTakeFirstOrThrow()).id;
    await app.inject({ method: 'POST', url: `/api/accounts/${fb}/check-sales`, headers: auth() });
    const job = (await app.inject({ method: 'POST', url: '/api/worker/jobs/claim', headers: w(), payload: { capabilities: [{ marketplace: 'facebook', jobTypes: ['check_sales'] }] } })).json();
    expect(job.payload.since).toBeTruthy();
    const r = await app.inject({ method: 'POST', url: `/api/worker/jobs/${job.id}/complete`, headers: w(), payload: { result: { sales: 'nope' } } });
    expect(r.statusCode).toBe(422);
    expect((await app.inject({ method: 'GET', url: `/api/jobs/${job.id}`, headers: auth() })).json().status).toBe('failed');
  });

  it('a reported login prompt marks the account and alerts', async () => {
    const fb = (await t.db.selectFrom('marketplace_account').select('id').where('marketplace', '=', 'facebook').executeTakeFirstOrThrow()).id;
    await app.inject({ method: 'POST', url: `/api/accounts/${fb}/check-sales`, headers: auth() });
    const job = (await app.inject({ method: 'POST', url: '/api/worker/jobs/claim', headers: w(), payload: { capabilities: [{ marketplace: 'facebook', jobTypes: ['check_sales'] }] } })).json();
    const r = await app.inject({
      method: 'POST',
      url: `/api/worker/jobs/${job.id}/fail`,
      headers: w(),
      payload: { error: { code: 'auth_required', message: 'Landed on the login page' } },
    });
    expect(r.statusCode).toBe(200);
    const accounts = (await app.inject({ method: 'GET', url: '/api/accounts', headers: auth() })).json();
    expect(accounts.find((a: { id: string }) => a.id === fb).status).toBe('needs_auth');
    const alerts = (await app.inject({ method: 'GET', url: '/api/alerts', headers: auth() })).json();
    expect(alerts.map((a: { kind: string }) => a.kind)).toContain('auth_required');
    await app.inject({ method: 'POST', url: `/api/alerts/${alerts[0].id}/resolve`, headers: auth() });
    const open = (await app.inject({ method: 'GET', url: '/api/alerts?includeResolved=false', headers: auth() })).json();
    expect(open).toHaveLength(alerts.length - 1);

    // After logging in again through noVNC, the user resumes the account.
    const resumed = await app.inject({ method: 'PATCH', url: `/api/accounts/${fb}`, headers: auth(), payload: { status: 'connected' } });
    expect(resumed.json().status).toBe('connected');
    // Resuming answers the alert.
    const after = (await app.inject({ method: 'GET', url: '/api/alerts', headers: auth() })).json();
    expect(after.map((a: { kind: string }) => a.kind)).not.toContain('auth_required');
  });
});

describe('eBay connect', () => {
  it('runs the OAuth redirect flow and starts an import', async () => {
    const start = (await app.inject({ method: 'POST', url: '/api/marketplaces/ebay/connect', headers: auth(), payload: {} })).json();
    const url = new URL(start.authorizeUrl);
    expect(url.searchParams.get('redirect_uri')).toBe('Test_User-TestApp-SBX-abcdef');

    const cb = await app.inject({ method: 'GET', url: `/api/marketplaces/ebay/oauth/callback?state=${start.state}&code=good-code` });
    expect(cb.statusCode).toBe(200);
    expect(cb.body).toContain('eBay: robin_thrifts (sandbox) is connected');

    const account = (await app.inject({ method: 'GET', url: '/api/accounts', headers: auth() }))
      .json()
      .find((a: { marketplace: string }) => a.marketplace === 'ebay');
    expect(account).toMatchObject({ externalUserId: 'robin_thrifts', status: 'connected' });
    const jobs = (await app.inject({ method: 'GET', url: `/api/jobs?accountId=${account.id}`, headers: auth() })).json();
    expect(jobs.map((j: { type: string }) => j.type).sort()).toEqual(['check_sales', 'import_listings']);

    // The state is single-use.
    const replay = await app.inject({ method: 'GET', url: `/api/marketplaces/ebay/oauth/callback?state=${start.state}&code=good-code` });
    expect(replay.statusCode).toBe(400);
  });

  it('accepts a pasted success-page URL and updates the same account', async () => {
    const start = (await app.inject({ method: 'POST', url: '/api/marketplaces/ebay/connect', headers: auth(), payload: {} })).json();
    const pasted = `https://auth2.ebay.com/oauth2/ThirdPartyAuthSucessFailure?isAuthSuccessful=true&code=another-code&expires_in=299`;
    const r = await app.inject({ method: 'POST', url: '/api/marketplaces/ebay/oauth/complete', headers: auth(), payload: { response: pasted } });
    expect(r.statusCode).toBe(200);
    expect(r.json().externalUserId).toBe('robin_thrifts');
    const ebayAccounts = (await t.db.selectFrom('marketplace_account').select('id').where('marketplace', '=', 'ebay').execute()).length;
    expect(ebayAccounts).toBe(1);
    expect(start.state).toBeTruthy();
  });

  it('shows a readable page when the user declines', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/marketplaces/ebay/oauth/callback?error=access_denied' });
    expect(r.statusCode).toBe(400);
    expect(r.headers['content-type']).toContain('text/html');
  });

  it('answers the account deletion challenge and acknowledges notifications', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/marketplaces/ebay/account-deletion?challenge_code=abc123' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('application/json');
    expect(r.json().challengeResponse).toMatch(/^[0-9a-f]{64}$/);
    const post = await app.inject({ method: 'POST', url: '/api/marketplaces/ebay/account-deletion', payload: { metadata: {}, notification: {} } });
    expect(post.statusCode).toBe(204);
  });
});
