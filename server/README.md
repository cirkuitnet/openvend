# OpenVend server

Fastify and Postgres. Design: [docs/architecture.md](../docs/architecture.md).

## Run with Docker

From the repository root, on an x86-64 machine:

```sh
cp .env.example .env        # set DB_PASSWORD and SECRET_KEY (openssl rand -base64 48)
docker compose up -d
docker compose logs server  # shows the setup code
```

Open <http://localhost:2290> and create the first user with that code. They become the admin.

To reach it from other devices at home, set `BIND_ADDRESS=0.0.0.0` in `.env`. From outside:
[docs/remote-access.md](../docs/remote-access.md).

Next, connect [eBay](../docs/ebay.md), [Facebook](../docs/worker.md) or [Mercari](../docs/mercari.md).

| To | Do |
|---|---|
| Update | `docker compose pull && docker compose up -d` |
| Pin a version | `OPENVEND_VERSION=sha-<commit>` in `.env`. Commits that only change docs or the website have no image. |
| Build from source | `docker compose up -d --build`. Takes several minutes and about 3 GB of memory. |
| Read the API docs | <http://localhost:2290/api/docs> |
| Change settings | [.env.example](../.env.example), and all of them in [src/config.ts](src/config.ts) |

## Develop

Needs Node 22 or later and a Postgres where you can create databases.

```sh
npm install                      # at the repository root
npm run build -w @openvend/contract
cd server
DATABASE_URL=postgres://... SECRET_KEY=$(openssl rand -base64 48) UPLOAD_DIR=./data NODE_ENV=development npm run dev
```

The web app is only served when `WEB_DIR` points at a build of it, see [app/README.md](../app/README.md).
After changing the API, [regenerate the app's client](../app/README.md#layout). CI fails when they differ.

Each test file creates and drops its own database:

```sh
TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm test
```

## Layout

```
src/
  main.ts  app.ts  config.ts    start, wiring, settings
  db/                           Kysely, schema types, migrations
  inventory/                    items, import, matching, sales, posting, take-downs, renewing, photos, alerts
  jobs/                         queue, runner, scheduler, pacing
  marketplaces/                 registry, eBay adapter, descriptors of the browser marketplaces
  live/                         connects the app to a worker's browser for signing in
  ai/  push/  login/            AI features, notifications, OpenID
  routes/  http/                REST endpoints, auth, OpenAPI
  dev/                          sample data for a dev instance
  lib/  cli/                    encryption, logs, setup code; migrate, export the OpenAPI spec
test/                           vitest
```
