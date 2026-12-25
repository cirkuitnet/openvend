import { writeFile } from 'node:fs/promises';
import { buildApp, createServices } from '../app.js';
import { loadConfig } from '../config.js';
import { createDb } from '../db/index.js';

// Write the OpenAPI spec to a file (or stdout). The app's Dart client is generated from it.
// Nothing connects to the database; the configuration only has to be valid.
const config = loadConfig({
  LOG_LEVEL: 'silent',
  // With the test data endpoints, which other servers don't have.
  OPENVEND_MODE: 'dev',
  DATABASE_URL: 'postgres://unused',
  SECRET_KEY: 'x'.repeat(32),
  JOBS_ENABLED: 'false',
});
const db = createDb(config.DATABASE_URL);
const { app } = await buildApp(createServices(config, db));
await app.ready();
const spec = `${JSON.stringify(app.swagger(), null, 2)}\n`;
const out = process.argv[2];
if (out) await writeFile(out, spec);
else process.stdout.write(spec);
await app.close();
await db.destroy();
