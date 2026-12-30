import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExternalListing, ListingDetails } from '@openvend/contract';
import { expect, it } from 'vitest';
import { loadConfig, serverHeaders } from '../src/config.js';
import { DetailsCollector } from '../src/marketplaces/facebook/details.js';
import { ListingCollector } from '../src/marketplaces/facebook/listings.js';
import { startStandIn } from '../src/marketplaces/facebook/stand-in.js';
import { startMercariStandIn } from '../src/marketplaces/mercari/stand-in.js';

const env = { OPENVEND_URL: 'http://server:8080', WORKER_TOKEN: 'ovw_x' };

it('only tells the server about dev mode when it is on', async () => {
  expect(await serverHeaders(loadConfig(env))).toEqual({ authorization: 'Bearer ovw_x' });
  expect(await serverHeaders(loadConfig({ ...env, OPENVEND_MODE: 'dev' }))).toMatchObject({ 'x-openvend-mode': 'dev' });
  expect(() => loadConfig({ ...env, OPENVEND_MODE: 'development' })).toThrow('OPENVEND_MODE');
});

it('starts with listings the worker can read, and remembers what happened to them', async () => {
  const config = { profileDir: await mkdtemp(join(tmpdir(), 'ov-stand-in-')), dev: { port: 0, url: 'http://localhost:2292' } };
  const headers = { cookie: 'xs=secret' };
  let fb = await startStandIn(config);

  const listings = new ListingCollector(config.dev.url);
  listings.addJson(JSON.stringify(fb.listings));
  expect(listings.listings.length).toBeGreaterThan(3);
  for (const l of listings.listings) ExternalListing.parse(l);
  const [first] = listings.listings;
  expect(first!.url).toBe('http://localhost:2292/marketplace/item/1001/');
  // The server downloads it with fetch, as it does with any photo.
  const photo = await fetch(first!.photoUrls![0]!);
  expect(photo.headers.get('content-type')).toBe('image/png');
  const details = new DetailsCollector('1001');
  details.addJson(JSON.stringify({ id: '1001', ...(fb.details['1001'] as object) }));
  expect(ListingDetails.parse(details.details).photoUrls).toHaveLength(2);

  const port = new URL(fb.origin).port;
  await fetch(`http://127.0.0.1:${port}/api/graphql/?sold=1002`, { method: 'POST', headers });
  await expect.poll(async () => {
    const again = await startStandIn(config);
    await again.close();
    return again.listings.find((l) => l.id === '1002')!.is_sold;
  }).toBe(true);
  await fb.close();

  fb = await startStandIn(config);
  await fetch(`${fb.origin}/start-over`, { method: 'POST', headers, redirect: 'manual' });
  expect(fb.listings.find((l) => l.id === '1002')!.is_sold).toBe(false);
  await fb.close();
});

it("has a stand-in for Mercari too, where something can be bought and that remembers it", async () => {
  expect(loadConfig({ ...env, OPENVEND_MODE: 'dev', MERCARI_STAND_IN_URL: 'http://192.168.1.20:2293/' }).dev).toEqual({
    port: 8090,
    url: 'http://localhost:2292',
    mercari: { port: 8091, url: 'http://192.168.1.20:2293' },
  });
  const config = { profileDir: await mkdtemp(join(tmpdir(), 'ov-stand-in-')), dev: { port: 0, url: 'http://localhost:2293' } };
  let mercari = await startMercariStandIn(config);
  const [first] = mercari.listings;
  expect(mercari.listings.filter((l) => l.status === 'on_sale').length).toBeGreaterThan(3);

  // Signed in, as the home page wants a buyer to be.
  const logIn = await fetch(`${mercari.origin}/login/`, { method: 'POST', redirect: 'manual' });
  const cookie = logIn.headers.get('set-cookie')!.split(';')[0]!;
  const send = (path: string, body = '') => fetch(`${mercari.origin}${path}`, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body });
  await send('/verification/', 'code=123456');
  await send(`/stand-in/sell/${first!.id}/`);
  expect(mercari.listings[0]).toMatchObject({ status: 'sold_out', order: { orderId: expect.any(String) } });
  await expect.poll(async () => {
    const again = await startMercariStandIn(config);
    await again.close();
    return again.listings[0]!.status;
  }).toBe('sold_out');

  await send('/stand-in/start-over/');
  expect(mercari.listings[0]!.status).toBe('on_sale');
  await mercari.close();
  mercari = await startMercariStandIn(config);
  expect(mercari.listings[0]!.status).toBe('on_sale');
  await mercari.close();
});
