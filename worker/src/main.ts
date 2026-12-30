import { loadConfig } from './config.js';
import { loadAdapters } from './marketplaces/index.js';
import { startWorker } from './worker.js';

const config = loadConfig();
const worker = startWorker(config, await loadAdapters(config));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void worker.stop().finally(() => process.exit(0)));
}
