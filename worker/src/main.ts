import { loadConfig } from './config.js';
import { FacebookAdapter } from './marketplaces/facebook/index.js';
import { startStandIn } from './stand-in.js';
import { startWorker } from './worker.js';

const config = loadConfig();
// The stand-in has nothing against speed.
const { dev } = config;
const facebook = dev ? new FacebookAdapter((await startStandIn({ ...config, dev })).origin, 0.1, dev.url) : new FacebookAdapter();

const worker = startWorker(config, [facebook]);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void worker.stop().finally(() => process.exit(0)));
}
