import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Services } from '../src/app.js';
import { hashPassword } from '../src/lib/crypto.js';
import { FakeProvider } from './fake-provider.js';
import { type TestDb, createTestDb, testApp, testServices } from './helpers.js';

const PASSWORD = 'correct horse battery';
const PUBLIC = 'https://shop.example.com';
/** A request from the internet, through the tunnel. */
const OUTSIDE = { host: 'shop.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.7' };
const HOME = { host: '192.168.1.20:2290', 'x-forwarded-for': '192.168.1.50' };
const REMOTE = '172.18.0.5';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let idp: FakeProvider;
let admin: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await app?.close();
  await t.drop();
});
beforeEach(async () => {
  await app?.close();
  await t.db.deleteFrom('login_provider').execute();
  await t.db.deleteFrom('app_user').execute();
  const password_hash = await hashPassword(PASSWORD);
  await t.db
    .insertInto('app_user')
    .values([
      { email: 'Sam@example.com', name: 'Sam', password_hash, is_admin: true },
      { email: 'robin@example.com', name: 'Robin', password_hash },
    ])
    .execute();
  idp = new FakeProvider();
  s = await testServices(t.db, idp.mock.fetch, { PUBLIC_URL: PUBLIC });
  ({ app } = await testApp(s));
  admin = (await password('sam@example.com', HOME)).json().token;
});

const password = (email: string, headers: Record<string, string>) =>
  app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: REMOTE, headers, payload: { email, password: PASSWORD } });

const save = (changes: Record<string, unknown> = {}, token = admin) =>
  app.inject({
    method: 'PUT',
    url: '/api/login-provider',
    headers: { ...HOME, authorization: `Bearer ${token}` },
    payload: { name: 'Example ID', issuer: idp.issuer, clientId: 'openvend', clientSecret: idp.secret, ...changes },
  });

const get = (url: string, headers: Record<string, string> = OUTSIDE) =>
  app.inject({ method: 'GET', url: url.replace(PUBLIC, ''), remoteAddress: REMOTE, headers });

const cookieOf = (res: Awaited<ReturnType<typeof get>>, name: string) => res.cookies.find((c) => c.name === name)?.value;

/** The whole trip in a browser, up to the answer to the provider's redirect. */
async function signIn(query = '') {
  const start = await get(`/api/auth/oidc/login${query}`);
  expect(start.statusCode).toBe(302);
  const back = idp.approve(start.headers.location as string);
  return get(back, { ...OUTSIDE, cookie: `ov_login=${cookieOf(start, 'ov_login')}` });
}

const users = async () =>
  (await app.inject({ method: 'GET', url: '/api/users', headers: { authorization: `Bearer ${admin}` } })).json() as {
    id: string;
    name: string;
    linked: boolean;
  }[];

describe('login through a provider', () => {
  it('logs in the user with that email address, and nobody else', async () => {
    expect((await save()).statusCode).toBe(200);
    const res = await signIn('?from=/alerts');
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/login?from=%2Falerts');
    expect(String(res.headers['set-cookie'])).toMatch(/ov_session=ovs_[^,]*HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
    const me = await get('/api/auth/me', { cookie: `ov_session=${cookieOf(res, 'ov_session')}` });
    expect(me.json()).toMatchObject({ name: 'Sam', isAdmin: true, linked: true });
    expect((await users()).filter((u) => u.linked).map((u) => u.name)).toEqual(['Sam']);

    idp.claims = { sub: 'sub-stranger', email: 'stranger@example.com', email_verified: true };
    const refused = await signIn();
    expect(refused.headers.location).toBe('/login?error=unknown_user');
    expect(cookieOf(refused, 'ov_session')).toBeUndefined();
    expect(await users()).toHaveLength(2);
  });

  it('asks with PKCE, state and nonce, and for the public address', async () => {
    await save();
    const url = new URL((await get('/api/auth/oidc/login', HOME)).headers.location as string);
    const q = Object.fromEntries(url.searchParams);
    expect(q).toMatchObject({
      client_id: 'openvend',
      response_type: 'code',
      code_challenge_method: 'S256',
      redirect_uri: `${PUBLIC}/api/auth/oidc/callback`,
      scope: 'openid email profile',
    });
    expect(q.state!.length).toBeGreaterThan(30);
    expect(q.nonce!.length).toBeGreaterThan(30);
  });

  it('refuses an email address the provider has not verified', async () => {
    await save();
    for (const claims of [{ email_verified: false }, { email_verified: 'false' }, { email_verified: null }, { email: 5 }]) {
      idp.claims = { sub: 'x', email: 'sam@example.com', email_verified: true, ...claims };
      expect((await signIn()).headers.location).toBe('/login?error=unverified');
    }
  });

  it('gets the email address from the userinfo endpoint if the ID token has none', async () => {
    await save();
    idp.claims = { sub: 'sub-robin' };
    idp.userinfo = { sub: 'sub-robin', email: 'robin@example.com', email_verified: true };
    expect((await signIn()).headers.location).toBe('/login');
    // Someone else's userinfo doesn't count.
    idp.claims = { sub: 'sub-other' };
    expect((await signIn()).headers.location).toBe('/login?error=failed');
  });

  it('sticks to the linked account, not to the email address', async () => {
    await save();
    await signIn();
    // Their address changed at the provider: still the same person.
    idp.claims = { sub: 'sub-sam', email: 'new@example.com', email_verified: true };
    expect((await signIn()).headers.location).toBe('/login');
    // Someone else has the old address now.
    idp.claims = { sub: 'sub-new-owner', email: 'sam@example.com', email_verified: true };
    expect((await signIn()).headers.location).toBe('/login?error=other_account');
    // Until an admin says so.
    const sam = (await users()).find((u) => u.name === 'Sam')!;
    const patch = (payload: object) =>
      app.inject({ method: 'PATCH', url: `/api/users/${sam.id}`, headers: { authorization: `Bearer ${admin}` }, payload });
    expect((await patch({ unlink: true })).json().linked).toBe(false);
    expect((await signIn()).headers.location).toBe('/login');
  });

  it("unlinks when the user's email address changes", async () => {
    await save();
    idp.claims = { sub: 'sub-robin', email: 'robin@example.com', email_verified: true };
    await signIn();
    const robin = (await users()).find((u) => u.name === 'Robin')!;
    const patch = (payload: object) =>
      app.inject({ method: 'PATCH', url: `/api/users/${robin.id}`, headers: { authorization: `Bearer ${admin}` }, payload });
    expect((await patch({ email: 'Robin@example.com', name: 'Robin' })).json().linked).toBe(true);
    expect((await patch({ email: 'robin@example.org' })).json().linked).toBe(false);
    expect((await signIn()).headers.location).toBe('/login?error=unknown_user');
  });

  it('refuses answers that belong to another browser, another attempt or another client', async () => {
    await save();
    const start = await get('/api/auth/oidc/login');
    const mine = { ...OUTSIDE, cookie: `ov_login=${cookieOf(start, 'ov_login')}` };
    // A link someone else prepared: no cookie, or the cookie of a different attempt.
    const theirs = idp.approve((await get('/api/auth/oidc/login')).headers.location as string);
    expect((await get(theirs)).headers.location).toBe('/login?error=expired');
    expect((await get(theirs, mine)).headers.location).toBe('/login?error=failed');
    expect((await get(theirs, { ...OUTSIDE, cookie: 'ov_login=made-up' })).headers.location).toBe('/login?error=expired');
    for (const bad of [{ nonce: 'other' }, { aud: 'other' }, { iss: 'https://evil.example.com' }, { exp: 1000, iat: 900 }]) {
      idp.tokenOverrides = bad;
      expect((await signIn()).headers.location).toBe('/login?error=failed');
    }
  });

  it('counts failed attempts toward the login limit', async () => {
    await save();
    idp.claims = { sub: 'x', email: 'stranger@example.com', email_verified: true };
    for (let i = 0; i < 10; i++) expect((await signIn()).headers.location).toBe('/login?error=unknown_user');
    expect((await signIn()).headers.location).toBe('/login?error=too_many');
  });

  it('says so when someone cancels, or the provider is down', async () => {
    await save();
    const start = await get('/api/auth/oidc/login?from=/alerts');
    const { searchParams } = new URL(start.headers.location as string);
    const cancelled = await get(`/api/auth/oidc/callback?error=access_denied&state=${searchParams.get('state')}`, {
      ...OUTSIDE,
      cookie: `ov_login=${cookieOf(start, 'ov_login')}`,
    });
    expect(cancelled.headers.location).toBe('/login?error=cancelled&from=%2Falerts');

    await save(); // forgets the endpoints it knew
    idp.mock.on(() => true, () => new Response('down', { status: 503 }));
    expect((await get('/api/auth/oidc/login')).headers.location).toBe('/login?error=unreachable');
  });
});

describe('from the phone app', () => {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redeem = (payload: object) => app.inject({ method: 'POST', url: '/api/auth/oidc/redeem', headers: HOME, payload });
  const appUrl = (html: string) =>
    new URL(/href="(io\.github\.cirkuitnet\.openvend:\/\/login[^"]*)"/.exec(html)![1]!.replaceAll('&amp;', '&'));

  it('returns a code that only the app that started can use', async () => {
    await save();
    const res = await signIn(`?challenge=${challenge}`);
    expect(res.statusCode).toBe(200);
    expect(cookieOf(res, 'ov_session')).toBeUndefined(); // the browser itself is not logged in
    const code = appUrl(res.body).searchParams.get('code')!;
    expect((await redeem({ code, verifier: randomBytes(32).toString('base64url') })).statusCode).toBe(400);
    const session = await redeem({ code, verifier });
    expect(session.json()).toMatchObject({ user: { name: 'Sam' } });
    const me = await get('/api/auth/me', { ...HOME, authorization: `Bearer ${session.json().token}` });
    expect(me.json().name).toBe('Sam');
  });

  it("doesn't take other sealed values or old codes", async () => {
    const userId = (await users())[0]!.id;
    const make = (changes: object) =>
      s.sealer.seal({ kind: 'app-code', expires: Date.now() + 1000, userId, challenge, ...changes }).toString('base64url');
    expect((await redeem({ code: make({}), verifier })).statusCode).toBe(200);
    expect((await redeem({ code: make({ expires: Date.now() - 1 }), verifier })).statusCode).toBe(400);
    expect((await redeem({ code: make({ kind: 'login-attempt' }), verifier })).statusCode).toBe(400);
    expect((await redeem({ code: 'made-up', verifier })).statusCode).toBe(400);
  });

  it('gets the reason when it fails', async () => {
    await save();
    idp.claims = { sub: 'x', email: 'stranger@example.com', email_verified: true };
    expect(appUrl((await signIn(`?challenge=${challenge}`)).body).searchParams.get('error')).toBe('unknown_user');
  });
});

describe('settings', () => {
  const status = async (headers: Record<string, string>) => (await get('/api/auth/status', headers)).json().provider;

  it('change nothing until an admin adds a provider, and only admins can', async () => {
    expect(await status(OUTSIDE)).toBeNull();
    expect((await get('/api/auth/oidc/login')).headers.location).toBe('/login?error=failed');
    const robin = (await password('robin@example.com', HOME)).json().token;
    expect((await save({}, robin)).statusCode).toBe(403);
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await app.inject({ method, url: '/api/login-provider', headers: { authorization: `Bearer ${robin}` } });
      expect(res.statusCode).toBe(403);
    }
    await save();
    expect(await status(HOME)).toEqual({
      name: 'Example ID',
      loginUrl: `${PUBLIC}/api/auth/oidc/login`,
      passwordsAllowed: true,
    });
  });

  it('never return the secret, and keep it for the same client only', async () => {
    const saved = await save({ issuer: 'https://id.example.com/app/openvend' });
    expect(saved.json()).toEqual({
      redirectUrl: `${PUBLIC}/api/auth/oidc/callback`,
      // As the provider spells it.
      provider: { name: 'Example ID', issuer: 'https://id.example.com/app/openvend/', clientId: 'openvend', passwordsHomeOnly: false },
    });
    expect((await save({ clientSecret: undefined, name: 'ID' })).json().provider.name).toBe('ID');
    expect((await signIn()).headers.location).toBe('/login');
    expect((await save({ clientSecret: undefined, clientId: 'another' })).statusCode).toBe(400);
  });

  it('take the address of the configuration document, and refuse one where nothing answers', async () => {
    expect((await save({ issuer: `${idp.issuer}.well-known/openid-configuration` })).json().provider.issuer).toBe(idp.issuer);
    const wrong = await save({ issuer: 'https://nothing.example.com' });
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().message).toContain('No OpenID provider answered at https://nothing.example.com');
    expect((await save({ issuer: 'ftp://id.example.com' })).statusCode).toBe(400);
  });

  it('work with a provider that only takes the secret in the header', async () => {
    idp.authMethods = ['client_secret_basic'];
    await save();
    expect((await signIn()).headers.location).toBe('/login');
  });

  it('can keep passwords to the home network, once the admin has used the provider', async () => {
    expect((await save({ passwordsHomeOnly: true })).statusCode).toBe(409);
    await save();
    await signIn();
    expect((await save({ passwordsHomeOnly: true })).statusCode).toBe(200);

    expect(await status(OUTSIDE)).toMatchObject({ passwordsAllowed: false });
    const refused = await password('sam@example.com', OUTSIDE);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().message).toBe('Passwords only work on the home network. Sign in with Example ID instead.');
    // A proxy that doesn't say who the client is makes everyone look local.
    expect((await password('sam@example.com', { host: 'shop.example.com' })).statusCode).toBe(403);
    expect((await signIn()).headers.location).toBe('/login');

    expect(await status(HOME)).toMatchObject({ passwordsAllowed: true });
    expect((await password('sam@example.com', HOME)).statusCode).toBe(200);

    const remove = await app.inject({ method: 'DELETE', url: '/api/login-provider', headers: { authorization: `Bearer ${admin}` } });
    expect(remove.statusCode).toBe(200);
    expect((await password('sam@example.com', OUTSIDE)).statusCode).toBe(200);
  });
});
