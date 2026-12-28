import { type Kysely, sql } from 'kysely';

/** Everything that decides what needs a person: see db/remembered.ts. */
const WHOLE_TABLES = ['item', 'photo', 'listing', 'item_marketplace', 'item_distinct'];

export async function up(db: Kysely<unknown>): Promise<void> {
  // A sequence, because counting up must not make one transaction wait for another.
  await sql`CREATE SEQUENCE inventory_version`.execute(db);
  await sql`SELECT nextval('inventory_version')`.execute(db);
  await sql`
    CREATE FUNCTION inventory_changed() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM nextval('inventory_version');
      RETURN NULL;
    END $$
  `.execute(db);
  for (const table of WHOLE_TABLES) {
    await sql`
      CREATE TRIGGER inventory_changed AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${sql.table(table)}
      FOR EACH STATEMENT EXECUTE FUNCTION inventory_changed()
    `.execute(db);
  }
  // These change all day in ways that don't matter: check-ins, progress, other kinds of jobs.
  await sql`
    CREATE TRIGGER inventory_added AFTER INSERT OR DELETE ON marketplace_account
    FOR EACH ROW EXECUTE FUNCTION inventory_changed()
  `.execute(db);
  await sql`
    CREATE TRIGGER inventory_changed AFTER UPDATE ON marketplace_account FOR EACH ROW
    WHEN ((OLD.marketplace, OLD.label, OLD.status, OLD.settings, OLD.credentials, OLD.worker_id, OLD.import_finished_at)
      IS DISTINCT FROM (NEW.marketplace, NEW.label, NEW.status, NEW.settings, NEW.credentials, NEW.worker_id, NEW.import_finished_at))
    EXECUTE FUNCTION inventory_changed()
  `.execute(db);
  await sql`
    CREATE TRIGGER inventory_added AFTER INSERT OR DELETE ON worker
    FOR EACH ROW EXECUTE FUNCTION inventory_changed()
  `.execute(db);
  await sql`
    CREATE TRIGGER inventory_changed AFTER UPDATE ON worker FOR EACH ROW
    WHEN ((OLD.capabilities, OLD.account_ids, OLD.revoked_at) IS DISTINCT FROM (NEW.capabilities, NEW.account_ids, NEW.revoked_at))
    EXECUTE FUNCTION inventory_changed()
  `.execute(db);
  await sql`
    CREATE TRIGGER inventory_added AFTER INSERT ON job FOR EACH ROW
    WHEN (NEW.type IN ('fetch_photo', 'post_listing')) EXECUTE FUNCTION inventory_changed()
  `.execute(db);
  await sql`
    CREATE TRIGGER inventory_removed AFTER DELETE ON job FOR EACH ROW
    WHEN (OLD.type IN ('fetch_photo', 'post_listing')) EXECUTE FUNCTION inventory_changed()
  `.execute(db);
  await sql`
    CREATE TRIGGER inventory_changed AFTER UPDATE ON job FOR EACH ROW
    WHEN (NEW.type IN ('fetch_photo', 'post_listing')
      AND (OLD.status, OLD.error, OLD.item_id) IS DISTINCT FROM (NEW.status, NEW.error, NEW.item_id))
    EXECUTE FUNCTION inventory_changed()
  `.execute(db);

  // Photos on their way, and how the last try to list an item went. There is a job for every photo.
  await sql`
    CREATE INDEX job_photo_waiting ON job (item_id) WHERE type = 'fetch_photo' AND status IN ('queued', 'running')
  `.execute(db);
  await sql`CREATE INDEX job_post ON job (account_id, item_id, created_at DESC) WHERE type = 'post_listing'`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX job_post, job_photo_waiting`.execute(db);
  await sql`DROP FUNCTION inventory_changed() CASCADE`.execute(db);
  await sql`DROP SEQUENCE inventory_version`.execute(db);
}
