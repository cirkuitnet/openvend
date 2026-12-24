import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import type { Browsers } from '../src/browsers.js';
import type { Config } from '../src/config.js';
import { JobLoop } from '../src/jobs.js';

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
