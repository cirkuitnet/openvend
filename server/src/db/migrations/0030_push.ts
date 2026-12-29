import { type Kysely, sql } from 'kysely';

/** Notifications on phones, through the server owner's own Firebase project. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE push_settings (
      id              boolean PRIMARY KEY DEFAULT true CHECK (id),
      project_id      text NOT NULL,
      -- The project's service account, sealed.
      key             bytea NOT NULL,
      -- What the apps need to register there.
      android         jsonb NOT NULL,
      ios             jsonb NOT NULL,
      updated_at      timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
  await sql`
    -- A phone that wants notifications, for as long as it is logged in.
    CREATE TABLE push_device (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      session_id      uuid NOT NULL UNIQUE REFERENCES session ON DELETE CASCADE,
      -- Firebase's id of the installed app. Null: that one is gone, and the app has yet to say the new one.
      fid             text UNIQUE,
      platform        text NOT NULL CHECK (platform IN ('android', 'ios')),
      sales           boolean NOT NULL,
      problems        boolean NOT NULL,
      created_at      timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE push_device, push_settings`.execute(db);
}
