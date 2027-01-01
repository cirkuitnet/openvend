import { mkdir } from 'node:fs/promises';
import { buildApp, createServices } from './app.js';
import { loadConfig } from './config.js';
import { createDb, migrateToLatest } from './db/index.js';
import { checkMode, keepMode } from './db/mode.js';
import { bundledWorkerHash } from './lib/bundled-worker.js';
import { setupCode } from './lib/setup-code.js';
import { loadOffers } from './marketplaces/offers.js';

const config = loadConfig();
const db = createDb(config.DATABASE_URL);
await checkMode(db, config.dev);
await migrateToLatest(db);
await keepMode(db, config.dev);
await mkdir(config.UPLOAD_DIR, { recursive: true });

const services = createServices(
  config,
  db,
  fetch,
  config.WORKER_TOKEN_FILE ? await bundledWorkerHash(config.WORKER_TOKEN_FILE) : null,
);
await loadOffers(db, services.registry);
const { app, runner, scheduler } = await buildApp(services);

if (config.dev) app.log.warn('dev mode: only sandboxes, and test data that can be wiped');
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
services.photos.checkStored(() => stopping).catch((err: unknown) => {
  if (!stopping) app.log.warn({ err }, 'could not check the stored photos');
});

// First run: whoever creates the admin has to show they can read this log. Printed plainly
// rather than through the JSON logger, so it is easy to spot and ignores LOG_LEVEL.
if (!(await db.selectFrom('app_user').select('id').limit(1).executeTakeFirst())) {
  console.log(
    `\n  OpenVend has no users yet. Open it in a browser and create the admin with this setup code:\n\n      ${setupCode(config.SECRET_KEY)}\n`,
  );
}
