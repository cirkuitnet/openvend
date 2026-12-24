import { randomUUID } from 'node:crypto';
import { mkdtemp, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { Browsers } from '../src/browsers.js';
import type { BrowserAdapter } from '../src/marketplaces/adapter.js';
import { FacebookAdapter } from '../src/marketplaces/facebook/index.js';
import { LiveSignIn } from '../src/sign-in.js';
import { type FakeFacebook, fakeFacebook } from './fake-facebook.js';

let fb: FakeFacebook;
let adapter: FacebookAdapter;
let browsers: Browsers;
let profiles: string;

beforeAll(async () => {
  fb = await fakeFacebook();
  adapter = new FacebookAdapter(fb.origin, 0.01);
  profiles = await mkdtemp(join(tmpdir(), 'ov-profiles-'));
  browsers = new Browsers(profiles, {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    // Containers and CI runners rarely allow Chrome's sandbox; the worker image does.
    chromiumSandbox: false,
  });
});
afterAll(() => fb.close());
beforeEach(() => {
  fb.posted.length = 0;
  fb.listings = [];
  fb.emptyText = true;
  fb.user = '1000123';
});

const until = async (ok: () => boolean) => {
  const deadline = Date.now() + 15_000;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** Signs in the way the web app does: watch pictures, send mouse and keyboard. */
function person(expectedUser: string | null = null) {
  const seen = { live: false, pictures: 0, size: [0, 0], jpeg: Buffer.alloc(0) as Buffer, notice: null as string | null };
  const signIn: LiveSignIn = new LiveSignIn(
    adapter,
    {
      live: () => (seen.live = true),
      picture: (w, h, jpeg) => {
        seen.pictures++;
        seen.size = [w, h];
        seen.jpeg = jpeg;
        signIn.ack();
      },
      notice: (m) => (seen.notice = m),
    },
    expectedUser,
    { width: 900, height: 640 },
  );
  const text = (t: string) => signIn.input({ type: 'text', text: t });
  const key = (k: 'Tab' | 'Enter') => signIn.input({ type: 'key', key: k, modifiers: [] });
  return {
    seen,
    signIn,
    async logIn() {
      await until(() => seen.live && seen.pictures > 0);
      const posts = fb.posted.length;
      // Click into the email field like a person: padding 40, heading, then the form.
      for (const action of ['move', 'down', 'up'] as const) signIn.input({ type: 'mouse', action, x: 150, y: 150, clickCount: 1 });
      text('robin@example.com');
      key('Tab');
      text('pässword €1');
      key('Enter');
      await until(() => fb.posted.length === posts + 1);
      await new Promise((r) => setTimeout(r, 1500));
      text('123456');
      key('Enter');
    },
  };
}

it('shows the login page, passes input on, and notices the sign-in; jobs then reuse it', async () => {
  const account = randomUUID();
  const p = person();
  const done = browsers.use(account, (c) => p.signIn.run(c));
  await p.logIn();
  expect(await done).toBe('1000123');
  expect(fb.posted).toEqual([{ email: 'robin@example.com', pass: 'pässword €1' }, { code: '123456' }]);
  expect(p.seen.jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  // The window took the size asked for.
  expect(p.seen.size[0]).toBeCloseTo(900, -1);
  expect(p.seen.size[1]).toBeCloseTo(640, -1);

  expect(await browsers.profiles()).toEqual([account]);
  // A killed container leaves a lock naming its old host; the profile must still open.
  await symlink('old-container-7', join(profiles, account, 'SingletonLock'));

  fb.listings = [
    { id: '11', marketplace_listing_title: 'Wool blanket', is_sold: false, is_live: true, listing_price: { amount: '65.00', currency: 'USD' } },
    { id: '12', marketplace_listing_title: 'Pitcher', is_sold: true, formatted_price: { text: '$1,030' } },
  ];
  const run = <T>(f: (ctx: { context: never; page: never }) => Promise<T>) =>
    browsers.use(account, (context) => f({ context: context as never, page: context.pages()[0] as never }));
  const imported = await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }));
  expect(imported).toMatchObject({
    complete: false,
    listings: [
      { externalId: '11', status: 'active', title: 'Wool blanket', price: { amountCents: 6500, currency: 'USD' } },
      { externalId: '12', status: 'sold', price: { amountCents: 103_000, currency: 'USD' } },
    ],
  });
  const sales = await run((ctx) =>
    adapter.checkSales(ctx, { accountId: account, since: new Date().toISOString(), activeExternalIds: ['12', '99'] }),
  );
  expect(sales.statusUpdates).toEqual([{ externalId: '12', status: 'sold' }]);

  // No listings is an answer; a page we can't read is not.
  fb.listings = [];
  expect(await run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }))).toEqual({ listings: [], complete: true });
  fb.emptyText = false;
  await expect(run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }))).rejects.toMatchObject({ code: 'error' });

  await browsers.forget(account);
  expect(await browsers.profiles()).toEqual([]);
  await expect(run((ctx) => adapter.importListings(ctx, { accountId: account, knownExternalIds: [] }))).rejects.toMatchObject({ code: 'auth_required' });
});

it('turns away a different user and lets the person try again', async () => {
  const p = person('42');
  const done = browsers.use(randomUUID(), (c) => p.signIn.run(c));
  await p.logIn();
  await until(() => p.seen.notice !== null);
  await new Promise((r) => setTimeout(r, 1000));
  fb.user = '42';
  await p.logIn();
  expect(await done).toBe('42');
});

it('stops when aborted', async () => {
  const p = person();
  const done = browsers.use(randomUUID(), (c) => p.signIn.run(c));
  await until(() => p.seen.live);
  p.signIn.abort();
  expect(await done).toBeNull();
});

it('turns passkeys down at once, so the page can offer something else', async () => {
  // Signing in starts on one site and asks for the passkey on another, and then in a new window.
  const server = createServer((req, res) => {
    const { port } = server.address() as AddressInfo;
    res.setHeader('content-type', 'text/html');
    if (req.url === '/') return res.end(`<script>location = 'http://localhost:${port}/ask'</script>`);
    res.end(`<title>asking</title><script>
      const challenge = new Uint8Array(32);
      const outcome = (p) => p.then(() => 'worked', (e) => e.name);
      (async () => {
        const saved = { type: 'public-key', id: new Uint8Array(32), transports: ['hybrid', 'internal'] };
        const used = await outcome(navigator.credentials.get({ publicKey: { challenge, rpId: 'localhost', allowCredentials: [saved] } }));
        const added = await outcome(navigator.credentials.create({ publicKey: { challenge, rp: { name: 'x' },
          user: { id: challenge, name: 'x', displayName: 'x' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } }));
        document.title = used + ' ' + added;
      })();
    </script>`);
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  const titles: string[] = [];
  const stub: BrowserAdapter = {
    id: 'stub',
    jobTypes: [],
    signInUrl: `http://127.0.0.1:${port}/`,
    async signedInUser({ page }) {
      titles.push(await page.title());
      if (titles.at(-1) !== 'NotAllowedError NotAllowedError') return null;
      if (page.context().pages().length > 1) return '1';
      await page.context().newPage().then((p) => p.goto(`http://localhost:${port}/ask`));
      return null;
    },
  };
  const signIn: LiveSignIn = new LiveSignIn(stub, { live() {}, notice() {}, picture: () => signIn.ack() }, null, { width: 900, height: 640 });
  const giveUp = setTimeout(() => signIn.abort(), 12_000);
  const user = await browsers.use(randomUUID(), (c) => signIn.run(c));
  clearTimeout(giveUp);
  server.closeAllConnections();
  server.close();
  expect({ user, last: titles.at(-1) }).toEqual({ user: '1', last: 'NotAllowedError NotAllowedError' });
});
