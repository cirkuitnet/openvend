import { sql } from 'kysely';
import type { Database } from './index.js';

const exists = async (db: Database, table: string): Promise<boolean> =>
  (await sql<{ found: boolean }>`SELECT to_regclass(${table}) IS NOT NULL AS found`.execute(db)).rows[0]!.found;

/**
 * A dev instance can wipe its data, and a normal one uses the real marketplaces, so neither may
 * open the other's database. Runs before the migrations, which would already change it.
 */
export async function checkMode(db: Database, dev: boolean): Promise<void> {
  const row = (await exists(db, 'server_mode')) ? await db.selectFrom('server_mode').select('dev').executeTakeFirst() : undefined;
  if (row) {
    if (row.dev === dev) return;
    throw new Error(
      row.dev
        ? 'This database belongs to a dev instance. Set OPENVEND_MODE=dev, or use another database'
        : 'This database holds a real inventory. A dev instance needs a database of its own',
    );
  }
  // From before the mode was kept: whatever is in use is real.
  if (dev && (await exists(db, 'app_user')) && (await db.selectFrom('app_user').select('id').limit(1).executeTakeFirst())) {
    throw new Error('This database is in use. A dev instance needs a database of its own');
  }
}

/** Remember the mode this database was first used in. */
export async function keepMode(db: Database, dev: boolean): Promise<void> {
  await db
    .insertInto('server_mode')
    .values({ dev })
    .onConflict((oc) => oc.doNothing())
    .execute();
}
