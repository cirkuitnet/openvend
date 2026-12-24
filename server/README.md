# OpenVend server

Fastify + Postgres. See [docs/architecture.md](../docs/architecture.md) for the design and
[docs/ebay.md](../docs/ebay.md) for eBay setup.

## Run with Docker

From the repository root:

```sh
cp .env.example .env        # set DB_PASSWORD and SECRET_KEY (openssl rand -base64 48)
docker compose up -d
```

This pulls `ghcr.io/cirkuitnet/openvend` and `openvend-worker` (x86-64), which CI publishes from
`main`. The worker is a browser for marketplaces like Facebook: see [docs/worker.md](../docs/worker.md). To update:
`docker compose pull && docker compose up -d`. To pin a version, set `OPENVEND_VERSION=sha-<commit>`
in `.env`. Pushes that only change docs or the website don't publish images, so pick a commit that did.

To build it from source instead, use `docker compose up -d --build`. That compiles the web app too,
so it takes several minutes and about 3 GB of free memory.

Open <http://localhost:2290> and create the first user, who becomes the admin. It asks for a
setup code, so that nobody else on your network can get there first. The server prints it to
its log until a user exists:

```sh
docker compose logs server
```

API docs: <http://localhost:2290/api/docs>.

HTTPS and access from outside your home: [docs/remote-access.md](../docs/remote-access.md).
Sign in with Google or another provider: [docs/openid.md](../docs/openid.md).

## Develop

Needs Node 22+ and a Postgres you can create databases on.

```sh
npm install                      # at the repo root (npm workspaces)
npm run build -w @openvend/contract
cd server
DATABASE_URL=postgres://... SECRET_KEY=$(openssl rand -base64 48) UPLOAD_DIR=./data NODE_ENV=development npm run dev
```

The server serves the web app only when `WEB_DIR` points at a build of it. To work on the app,
see [app/README.md](../app/README.md).

After changing the API, regenerate the app's client (see [app/README.md](../app/README.md#layout)).
CI fails when they are out of step.

Tests use a real Postgres. Each test file creates and drops its own database:

```sh
TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm test
```

## Configuration

All environment variables, with defaults, are in [src/config.ts](src/config.ts) and
[.env.example](../.env.example).

## Layout

```
src/
  app.ts               service wiring, Fastify setup
  main.ts              entrypoint: migrate, serve, run jobs
  config.ts
  db/                  Kysely, schema types, migrations
  ai/                  optional AI features: providers, prompts, photos made ready to send
  inventory/           matcher, importer, search, SKUs, sales/delist rules, photos, alerts
  jobs/                queue, job service (apply results/failures), runner, scheduler
  marketplaces/
    registry.ts        descriptors and server adapters
    ebay/              OAuth, Trading + Fulfillment API client, mapping, adapter
  live/                joins the app and a worker's browser for signing in
  routes/              REST endpoints
  http/                auth hooks, DTOs, OpenAPI naming, web app hosting
test/                  vitest, against a real Postgres
```
