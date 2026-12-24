import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- The OpenID Connect provider people can log in with (Google, Authentik, ...). At most one row.
    CREATE TABLE login_provider (
      id                  boolean PRIMARY KEY DEFAULT true CHECK (id),
      name                text NOT NULL,
      issuer              text NOT NULL,
      client_id           text NOT NULL,
      client_secret       bytea NOT NULL,
      passwords_home_only boolean NOT NULL DEFAULT false,
      updated_at          timestamptz NOT NULL DEFAULT now()
    );

    -- Which account at the provider is this person's, once they have used it. The provider never
    -- reuses a subject, but an email address can move to someone else.
    ALTER TABLE app_user ADD COLUMN oidc_issuer text;
    ALTER TABLE app_user ADD COLUMN oidc_subject text;
    ALTER TABLE app_user ADD CHECK ((oidc_issuer IS NULL) = (oidc_subject IS NULL));
    CREATE UNIQUE INDEX app_user_oidc ON app_user (oidc_issuer, oidc_subject);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE app_user DROP COLUMN oidc_issuer;
    ALTER TABLE app_user DROP COLUMN oidc_subject;
    DROP TABLE login_provider;
  `.execute(db);
}
