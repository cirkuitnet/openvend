import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import type { Browsers } from '../src/browsers.js';
import type { Config } from '../src/config.js';
import { JobLoop } from '../src/jobs.js';
import type { BrowserAdapter } from '../src/marketplaces/adapter.js';

it("doesn't flood a server that answers right away with no work", async () => {
  let claims = 0;
  const server = createServer((req, res) => {
    claims += 1;
    req.resume();
    res.writeHead(204).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const config = {
    serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token: async () => 'ovw_test',
  } as unknown as Config;
  const loop = new JobLoop(config, {} as Browsers, new Map(), () => false);

  const running = loop.start();
  await new Promise((r) => setTimeout(r, 2500));
  loop.stop();
  await running;
  server.closeAllConnections();
  server.close();

  expect(claims).toBeGreaterThanOrEqual(2);
  expect(claims).toBeLessThanOrEqual(3);
});

it('drops a job the server took back, and hands one back when a sign-in needs the browser', async () => {
  const job = (id: string) => ({
    id,
    type: 'import_listings',
    marketplace: 'stub',
    accountId: '00000000-0000-4000-8000-0000000000b1',
    payload: { accountId: '00000000-0000-4000-8000-0000000000b1' },
    attempt: 1,
    leaseExpiresAt: new Date().toISOString(),
  });
  const calledOff = '00000000-0000-4000-8000-000000000001';
  const interrupted = '00000000-0000-4000-8000-000000000002';
  const clicked = '00000000-0000-4000-8000-000000000003';
  const queue = [job(calledOff), job(clicked), job(interrupted)];
  const posts: [string, unknown][] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const path = req.url!.replace('/api/worker/jobs/', '');
    if (path === 'claim') {
      const next = queue.shift();
      return next ? res.end(JSON.stringify(next)) : res.writeHead(204).end();
    }
    posts.push([path, JSON.parse(body)]);
    res.writeHead(path === `${calledOff}/progress` ? 409 : 200).end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const config = {
    serverUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token: async () => 'ovw_test',
  } as unknown as Config;
  const browsers = { use: (_: string, task: (c: unknown) => unknown) => task({ pages: () => [{}] }) } as unknown as Browsers;
  let visits = 0;
  const adapter: BrowserAdapter = {
    id: 'stub',
    jobTypes: ['import_listings'],
    signInUrl: '',
    signedInUser: async () => null,
    async importListings({ signal, report, acting }) {
      if (++visits === 2) {
        acting!();
        throw new Error('Lost the page');
      }
      if (visits === 3) setTimeout(() => loop.makeWay(), 50);
      await report!([], visits);
      if (!signal!.aborted) await new Promise((r) => signal!.addEventListener('abort', r));
      throw new Error('Target closed');
    },
  };
  const loop: JobLoop = new JobLoop(config, browsers, new Map([['stub', adapter]]), () => false);
  const running = loop.start();
  while (!posts.some(([path]) => path === `${interrupted}/fail`)) await new Promise((r) => setTimeout(r, 50));
  loop.stop();
  await running;
  server.closeAllConnections();
  server.close();

  expect(posts).toEqual([
    [`${calledOff}/progress`, { listings: [], scanned: 1 }],
    // It may have changed something before it failed; the next one didn't.
    [`${clicked}/fail`, { error: { code: 'error', message: 'Lost the page', acted: true } }],
    [`${interrupted}/progress`, { listings: [], scanned: 3 }],
    [`${interrupted}/fail`, { error: { code: 'transient', message: 'Interrupted by a sign-in.', retryable: true, retryAfterSeconds: 600 } }],
  ]);
});
