import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE app_user (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email         text NOT NULL,
      name          text NOT NULL,
      password_hash text NOT NULL,
      is_admin      boolean NOT NULL DEFAULT false,
      created_at    timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX app_user_email ON app_user (lower(email));

    CREATE TABLE session (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id      uuid NOT NULL REFERENCES app_user ON DELETE CASCADE,
      token_hash   text NOT NULL UNIQUE,
      created_at   timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz NOT NULL DEFAULT now(),
      expires_at   timestamptz NOT NULL
    );

    -- Inventory: one row per physical item (or a stack of identical items via quantity).
    CREATE TYPE item_status AS ENUM ('draft', 'active', 'sold', 'archived');
    CREATE TABLE item (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sku         text,
      title       text NOT NULL,
      description text NOT NULL DEFAULT '',
      price_cents integer CHECK (price_cents >= 0),
      cost_cents  integer CHECK (cost_cents >= 0),
      currency    char(3) NOT NULL DEFAULT 'USD',
      quantity    integer NOT NULL DEFAULT 1 CHECK (quantity >= 0),
      condition   text,
      brand       text,
      size        text,
      category    text,
      notes       text NOT NULL DEFAULT '',
      status      item_status NOT NULL DEFAULT 'active',
      sold_at     timestamptz,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX item_sku ON item (lower(sku)) WHERE sku IS NOT NULL;
    CREATE INDEX item_status_idx ON item (status, created_at DESC);

    CREATE TABLE photo (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      item_id      uuid NOT NULL REFERENCES item ON DELETE CASCADE,
      position     integer NOT NULL DEFAULT 0,
      -- Path under UPLOAD_DIR. NULL until an imported photo has been downloaded.
      storage_key  text,
      -- Where an imported photo came from.
      source_url   text,
      content_type text,
      bytes        integer,
      sha256       text,
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX photo_item ON photo (item_id, position);

    -- A seller account on one marketplace. Several per marketplace are allowed.
    CREATE TYPE account_status AS ENUM ('connected', 'needs_auth', 'paused');
    CREATE TABLE marketplace_account (
      id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      marketplace         text NOT NULL,
      label               text NOT NULL,
      external_user_id    text,
      status              account_status NOT NULL DEFAULT 'needs_auth',
      status_reason       text,
      -- AES-256-GCM sealed JSON (OAuth tokens). NULL for browser-session marketplaces,
      -- whose sessions live in the worker's browser profile, never on the server.
      credentials         bytea,
      settings            jsonb NOT NULL DEFAULT '{}',
      sales_checked_until timestamptz,
      last_import_at      timestamptz,
      created_at          timestamptz NOT NULL DEFAULT now(),
      updated_at          timestamptz NOT NULL DEFAULT now(),
      UNIQUE (marketplace, external_user_id)
    );

    -- A listing of an item on one marketplace account.
    CREATE TYPE listing_status AS ENUM ('active', 'sold', 'ended', 'draft', 'unknown');
    -- linked: belongs to item_id. review: imported, waiting for a human to link it or make
    -- it a new item. ignored: not tracked.
    CREATE TYPE link_state AS ENUM ('linked', 'review', 'ignored');
    CREATE TABLE listing (
      id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id          uuid NOT NULL REFERENCES marketplace_account ON DELETE CASCADE,
      marketplace         text NOT NULL,
      item_id             uuid REFERENCES item ON DELETE RESTRICT,
      link_state          link_state NOT NULL,
      match_candidates    jsonb NOT NULL DEFAULT '[]',
      external_id         text NOT NULL,
      url                 text,
      status              listing_status NOT NULL,
      title               text NOT NULL,
      price_cents         integer,
      currency            char(3),
      quantity            integer,
      sku                 text,
      -- Last normalized ExternalListing from the adapter.
      data                jsonb NOT NULL DEFAULT '{}',
      -- Set when OpenVend wants this listing gone (item sold elsewhere); cleared once ended.
      delist_requested_at timestamptz,
      listed_at           timestamptz,
      first_seen_at       timestamptz NOT NULL DEFAULT now(),
      last_seen_at        timestamptz NOT NULL DEFAULT now(),
      ended_at            timestamptz,
      sold_at             timestamptz,
      created_at          timestamptz NOT NULL DEFAULT now(),
      updated_at          timestamptz NOT NULL DEFAULT now(),
      UNIQUE (account_id, external_id),
      CHECK ((link_state = 'linked') = (item_id IS NOT NULL))
    );
    CREATE INDEX listing_item ON listing (item_id) WHERE item_id IS NOT NULL;
    CREATE INDEX listing_review ON listing (account_id) WHERE link_state = 'review';

    -- One sale of one listing (an order line), or a manual "sold". No buyer data, by design.
    CREATE TYPE sale_source AS ENUM ('api', 'worker', 'manual');
    CREATE TABLE sale_event (
      id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      item_id           uuid REFERENCES item ON DELETE SET NULL,
      listing_id        uuid REFERENCES listing ON DELETE SET NULL,
      account_id        uuid REFERENCES marketplace_account ON DELETE SET NULL,
      marketplace       text,
      source            sale_source NOT NULL,
      external_order_id text,
      external_line_id  text,
      quantity          integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
      price_cents       integer,
      currency          char(3),
      cancelled         boolean NOT NULL DEFAULT false,
      sold_at           timestamptz NOT NULL,
      created_at        timestamptz NOT NULL DEFAULT now(),
      UNIQUE (account_id, external_order_id, external_line_id)
    );
    CREATE INDEX sale_event_item ON sale_event (item_id);

    -- Job queue. executor = server: run by the in-process runner (API adapters, internal
    -- work). executor = worker: claimed over HTTP by a browser worker or the extension.
    CREATE TYPE job_status AS ENUM ('queued', 'running', 'succeeded', 'failed', 'cancelled');
    CREATE TABLE job (
      id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      type             text NOT NULL,
      executor         text NOT NULL CHECK (executor IN ('server', 'worker')),
      marketplace      text,
      account_id       uuid REFERENCES marketplace_account ON DELETE CASCADE,
      item_id          uuid REFERENCES item ON DELETE SET NULL,
      listing_id       uuid REFERENCES listing ON DELETE SET NULL,
      payload          jsonb NOT NULL DEFAULT '{}',
      result           jsonb,
      error            jsonb,
      status           job_status NOT NULL DEFAULT 'queued',
      priority         integer NOT NULL DEFAULT 0,
      attempts         integer NOT NULL DEFAULT 0,
      max_attempts     integer NOT NULL DEFAULT 5,
      run_after        timestamptz NOT NULL DEFAULT now(),
      dedupe_key       text,
      lease_owner      text,
      lease_expires_at timestamptz,
      created_at       timestamptz NOT NULL DEFAULT now(),
      started_at       timestamptz,
      finished_at      timestamptz,
      updated_at       timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX job_dedupe ON job (dedupe_key) WHERE status IN ('queued', 'running');
    CREATE INDEX job_claim ON job (executor, priority DESC, run_after) WHERE status = 'queued';
    CREATE INDEX job_running ON job (lease_expires_at) WHERE status = 'running';
    CREATE INDEX job_running_account ON job (account_id) WHERE status = 'running';
    CREATE INDEX job_recent ON job (created_at DESC);

    CREATE TABLE worker (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name         text NOT NULL,
      kind         text NOT NULL CHECK (kind IN ('browser', 'extension')),
      token_hash   text NOT NULL UNIQUE,
      -- NULL: may work for any account. Otherwise only these accounts.
      account_ids  uuid[],
      capabilities jsonb NOT NULL DEFAULT '[]',
      last_seen_at timestamptz,
      created_at   timestamptz NOT NULL DEFAULT now(),
      revoked_at   timestamptz
    );

    CREATE TABLE import_run (
      id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      account_id uuid NOT NULL REFERENCES marketplace_account ON DELETE CASCADE,
      job_id     uuid REFERENCES job ON DELETE SET NULL,
      complete   boolean NOT NULL,
      stats      jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX import_run_account ON import_run (account_id, created_at DESC);

    -- Things a human should look at. The hook for push notifications.
    CREATE TABLE alert (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind        text NOT NULL,
      message     text NOT NULL,
      account_id  uuid REFERENCES marketplace_account ON DELETE CASCADE,
      item_id     uuid REFERENCES item ON DELETE CASCADE,
      listing_id  uuid REFERENCES listing ON DELETE CASCADE,
      job_id      uuid REFERENCES job ON DELETE SET NULL,
      created_at  timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz
    );
    CREATE INDEX alert_open ON alert (created_at DESC) WHERE resolved_at IS NULL;

    CREATE TABLE oauth_state (
      state       text PRIMARY KEY,
      marketplace text NOT NULL,
      user_id     uuid NOT NULL REFERENCES app_user ON DELETE CASCADE,
      account_id  uuid REFERENCES marketplace_account ON DELETE CASCADE,
      created_at  timestamptz NOT NULL DEFAULT now(),
      expires_at  timestamptz NOT NULL
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE oauth_state, alert, import_run, worker, job, sale_event, listing,
      marketplace_account, photo, item, session, app_user;
    DROP TYPE job_status, sale_source, link_state, listing_status, account_status, item_status;
  `.execute(db);
}
