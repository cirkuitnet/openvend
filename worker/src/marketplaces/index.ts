import type { Config } from '../config.js';
import type { BrowserAdapter } from './adapter.js';
import { FacebookAdapter } from './facebook/index.js';
import { startStandIn } from './facebook/stand-in.js';
import { MercariAdapter } from './mercari/index.js';
import { startMercariStandIn } from './mercari/stand-in.js';

/**
 * Every marketplace this worker can use: one line each, and nothing else here knows them by name. For a
 * server in dev mode each one starts its stand-in, and never opens the real site.
 */
const marketplaces: ((config: Config) => Promise<BrowserAdapter>)[] = [
  // The stand-in has nothing against speed.
  async ({ dev, ...config }) => (dev ? new FacebookAdapter((await startStandIn({ ...config, dev })).origin, 0.1, dev.url) : new FacebookAdapter()),
  async ({ dev, ...config }) => (dev ? new MercariAdapter((await startMercariStandIn({ ...config, dev: dev.mercari })).origin, 0.1, dev.mercari.url) : new MercariAdapter()),
];

export const loadAdapters = (config: Config): Promise<BrowserAdapter[]> => Promise.all(marketplaces.map((start) => start(config)));
