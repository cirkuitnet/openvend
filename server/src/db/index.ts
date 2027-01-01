import { Kysely, PostgresDialect } from 'kysely';
import { type Migration, type MigrationProvider, Migrator } from 'kysely/migration';
import pg from 'pg';
import * as m0001 from './migrations/0001_initial.js';
import * as m0002 from './migrations/0002_worker_profiles.js';
import * as m0003 from './migrations/0003_sale_restore.js';
import * as m0004 from './migrations/0004_import_progress.js';
import * as m0005 from './migrations/0005_login_provider.js';
import * as m0006 from './migrations/0006_tags.js';
import * as m0007 from './migrations/0007_marketplace_choices.js';
import * as m0008 from './migrations/0008_ai_and_search.js';
import * as m0009 from './migrations/0009_taken_down.js';
import * as m0010 from './migrations/0010_texts_photo_checks_duplicates.js';
import * as m0011 from './migrations/0011_listing_details.js';
import * as m0012 from './migrations/0012_posting_details.js';
import * as m0013 from './migrations/0013_ai_headers.js';
import * as m0014 from './migrations/0014_list_automatically.js';
import * as m0015 from './migrations/0015_list_now.js';
import * as m0016 from './migrations/0016_server_mode.js';
import * as m0017 from './migrations/0017_listing_covers.js';
import * as m0018 from './migrations/0018_renew_listings.js';
import * as m0019 from './migrations/0019_wait_for_description.js';
import * as m0020 from './migrations/0020_confirmed_import.js';
import * as m0021 from './migrations/0021_inventory_version.js';
import * as m0022 from './migrations/0022_list_position.js';
import * as m0023 from './migrations/0023_handed_over.js';
import * as m0024 from './migrations/0024_pending_listings.js';
import * as m0025 from './migrations/0025_category_names.js';
import * as m0026 from './migrations/0026_told_sale.js';
import * as m0027 from './migrations/0027_second_look.js';
import * as m0028 from './migrations/0028_sizes.js';
import * as m0029 from './migrations/0029_larger_photos.js';
import * as m0030 from './migrations/0030_push.js';
import * as m0031 from './migrations/0031_listing_default.js';
import * as m0032 from './migrations/0032_readable_errors.js';
import * as m0033 from './migrations/0033_field_offers.js';
import * as m0034 from './migrations/0034_item_answers.js';
import * as m0035 from './migrations/0035_sure_answers.js';
import type { DB } from './schema.js';

export type Database = Kysely<DB>;

export function createDb(connectionString: string, poolSize = 10): Database {
  const pool = new pg.Pool({ connectionString, max: poolSize });
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

/** Migrations are compiled in, so the image needs no migration files on disk. */
const migrations: Record<string, Migration> = {
  '0001_initial': m0001,
  '0002_worker_profiles': m0002,
  '0003_sale_restore': m0003,
  '0004_import_progress': m0004,
  '0005_login_provider': m0005,
  '0006_tags': m0006,
  '0007_marketplace_choices': m0007,
  '0008_ai_and_search': m0008,
  '0009_taken_down': m0009,
  '0010_texts_photo_checks_duplicates': m0010,
  '0011_listing_details': m0011,
  '0012_posting_details': m0012,
  '0013_ai_headers': m0013,
  '0014_list_automatically': m0014,
  '0015_list_now': m0015,
  '0016_server_mode': m0016,
  '0017_listing_covers': m0017,
  '0018_renew_listings': m0018,
  '0019_wait_for_description': m0019,
  '0020_confirmed_import': m0020,
  '0021_inventory_version': m0021,
  '0022_list_position': m0022,
  '0023_handed_over': m0023,
  '0024_pending_listings': m0024,
  '0025_category_names': m0025,
  '0026_told_sale': m0026,
  '0027_second_look': m0027,
  '0028_sizes': m0028,
  '0029_larger_photos': m0029,
  '0030_push': m0030,
  '0031_listing_default': m0031,
  '0032_readable_errors': m0032,
  '0033_field_offers': m0033,
  '0034_item_answers': m0034,
  '0035_sure_answers': m0035,
};

class StaticProvider implements MigrationProvider {
  async getMigrations(): Promise<Record<string, Migration>> {
    return migrations;
  }
}

export async function migrateToLatest(db: Kysely<unknown> | Database): Promise<string[]> {
  const migrator = new Migrator({
    db: db as Kysely<unknown>,
    provider: new StaticProvider(),
    migrationTableName: 'migration',
    migrationLockTableName: 'migration_lock',
    // Features land in any order, so a lower number can arrive after a higher one has run.
    allowUnorderedMigrations: true,
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error) throw error;
  for (const r of results ?? []) {
    if (r.status === 'Error') throw new Error(`Migration ${r.migrationName} failed`);
  }
  return (results ?? []).map((r) => r.migrationName);
}

/** Serialize a value for a jsonb column. */
export function json(value: unknown): string {
  return JSON.stringify(value);
}
