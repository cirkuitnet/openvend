import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LoginLimiter } from '../src/http/login-limiter.js';
import { hashPassword } from '../src/lib/crypto.js';
import { FetchMock, type TestDb, createTestDb, testApp, testServices } from './helpers.js';

// What changes when the server can be reached from the internet, through a proxy or tunnel.

const PASSWORD = 'correct horse battery';
let t: TestDb;
let app: FastifyInstance;

beforeAll(async () => {
  t = await createTestDb();
  await t.db
    .insertInto('app_user')
    .values({ email: 'sam@example.com', name: 'Sam', password_hash: await hashPassword(PASSWORD), is_admin: true })
    .execute();
});
afterAll(async () => {
  await app?.close();
  await t.drop();
});
beforeEach(async () => {
  await app?.close(); // a new app starts with an empty limiter
  const s = await testServices(t.db, new FetchMock().fetch, { PUBLIC_URL: 'https://shop.example.com' });
  ({ app } = await testApp(s));
});

const login = (password: string, headers: Record<string, string> = {}, remoteAddress = '172.18.0.5') =>
  app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, headers, payload: { email: 'sam@example.com', password } });

describe('login limit', () => {
  it('stops an address after ten wrong passwords, even for the right one', async () => {
    const from = { 'x-forwarded-for': '203.0.113.7' };
    const tries = await Promise.all(Array.from({ length: 14 }, () => login('wrong', from)));
    expect(tries.filter((r) => r.statusCode === 401)).toHaveLength(10);
    const blocked = await login(PASSWORD, from);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toBe('Too many attempts. Try again in 15 minutes.');
    expect((await login(PASSWORD, { 'x-forwarded-for': '203.0.113.8' })).statusCode).toBe(200);
  });

  it("can't be dodged by making up X-Forwarded-For", async () => {
    // A proxy appends the address it saw to whatever the client sent.
    for (let i = 0; i < 10; i++) await login('wrong', { 'x-forwarded-for': `10.0.0.${i}, 203.0.113.7` });
    expect((await login(PASSWORD, { 'x-forwarded-for': '10.0.0.99, 203.0.113.7' })).statusCode).toBe(429);
    // Nor by connecting directly from an address that isn't a trusted proxy.
    for (let i = 0; i < 10; i++) await login('wrong', { 'x-forwarded-for': `10.0.0.${i}` }, '198.51.100.1');
    expect((await login(PASSWORD, { 'x-forwarded-for': '10.0.0.99' }, '198.51.100.1')).statusCode).toBe(429);
  });

  it('does not count successful logins', async () => {
    for (let i = 0; i < 12; i++) expect((await login(PASSWORD)).statusCode).toBe(200);
  });

  it('covers changing the password', async () => {
    const token = (await login(PASSWORD)).json().token;
    const change = () =>
      app.inject({
        method: 'POST',
        url: '/api/auth/password',
        headers: { authorization: `Bearer ${token}` },
        payload: { currentPassword: 'wrong', newPassword: 'another long password' },
      });
    for (let i = 0; i < 10; i++) expect((await change()).statusCode).toBe(403);
    expect((await change()).statusCode).toBe(429);
  });

  it('limits guesses spread over many addresses, without locking out the home network', () => {
    let now = 0;
    const limiter = new LoginLimiter(() => now);
    for (let i = 0; i < 50; i++) limiter.attempt(`203.0.113.${i}`, 'sam@example.com');
    expect(() => limiter.attempt('203.0.113.99', 'SAM@example.com')).toThrow('Too many attempts');
    limiter.attempt('203.0.113.99', 'robin@example.com');
    limiter.attempt('192.168.1.20', 'sam@example.com');
    now = 15 * 60_000;
    limiter.attempt('203.0.113.99', 'sam@example.com');
  });

  it('treats an IPv6 /64 as one address', () => {
    const limiter = new LoginLimiter();
    for (let i = 0; i < 10; i++) limiter.attempt(`2001:db8:0:1::${i}`);
    expect(() => limiter.attempt('2001:db8::1:aaaa:bbbb:cccc:dddd')).toThrow('Too many attempts');
    limiter.attempt('2001:db8:0:2::1');
  });
});

describe('session cookie', () => {
  const cookie = async (headers: Record<string, string>) => String((await login(PASSWORD, headers)).headers['set-cookie']);

  it('is Secure over HTTPS and still works by address on the home network', async () => {
    expect(await cookie({ host: 'shop.example.com', 'x-forwarded-proto': 'https' })).toContain('; Secure');
    expect(await cookie({ host: 'shop.example.com' })).toContain('; Secure');
    expect(await cookie({ host: '192.168.1.20:2290' })).not.toContain('Secure');
  });
});

describe('requests from other websites', () => {
  const logout = async (headers: Record<string, string>) => {
    const token = (await login(PASSWORD)).json().token;
    return (await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: `ov_session=${token}`, ...headers } })).statusCode;
  };

  it('are refused, also from a neighbouring subdomain', async () => {
    expect(await logout({ host: 'shop.example.com', origin: 'https://example.com' })).toBe(403);
    expect(await logout({ host: 'shop.example.com', origin: 'null' })).toBe(403);
  });

  it('are told apart from the app itself, by public or home address', async () => {
    expect(await logout({ host: 'shop.example.com', origin: 'https://shop.example.com' })).toBe(200);
    expect(await logout({ host: '192.168.1.20:2290', origin: 'http://192.168.1.20:2290' })).toBe(200);
    expect(await logout({ host: 'server:8080', origin: 'https://shop.example.com' })).toBe(200);
  });
});
