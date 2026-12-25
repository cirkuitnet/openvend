import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- Whether this database belongs to a dev instance. At most one row, written on the first start.
    CREATE TABLE server_mode (
      id  boolean PRIMARY KEY DEFAULT true CHECK (id),
      dev boolean NOT NULL
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE server_mode;`.execute(db);
}
