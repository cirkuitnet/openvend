import { mkdir } from 'node:fs/promises';
import { buildApp, createServices } from './app.js';
import { loadConfig } from './config.js';
import { createDb, migrateToLatest } from './db/index.js';

const config = loadConfig();
const db = createDb(config.DATABASE_URL);
await migrateToLatest(db);
await mkdir(config.UPLOAD_DIR, { recursive: true });

const services = createServices(config, db);
const { app, runner, scheduler } = await buildApp(services);

if (!config.ebay) app.log.warn('eBay is not configured (EBAY_CLIENT_ID etc.); the eBay adapter is off');
if (config.JOBS_ENABLED) {
  runner.start();
  scheduler.start();
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, 'shutting down');
  scheduler.stop();
  await app.close();
  await runner.stop();
  await db.destroy();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.HOST, port: config.PORT });
