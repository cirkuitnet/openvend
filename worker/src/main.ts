import { loadConfig } from './config.js';
import { FacebookAdapter } from './marketplaces/facebook/index.js';
import { startWorker } from './worker.js';

const worker = startWorker(loadConfig(), [new FacebookAdapter()]);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void worker.stop().finally(() => process.exit(0)));
}
