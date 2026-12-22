# OpenVend server

Fastify + Postgres. See [docs/architecture.md](../docs/architecture.md) for the design and
[docs/ebay.md](../docs/ebay.md) for eBay setup.

## Run with Docker

From the repository root:

```sh
cp .env.example .env        # set DB_PASSWORD and SECRET_KEY (openssl rand -base64 48)
docker compose up -d --build
```

Then create the first user (becomes admin):

```sh
curl -X POST http://localhost:2290/api/auth/setup -H 'content-type: application/json' \
  -d '{"email":"you@example.com","name":"You","password":"a long password"}'
```

API docs: <http://localhost:2290/api/docs>.

## Develop

Needs Node 22+ and a Postgres you can create databases on.

```sh
npm install                      # at the repo root (npm workspaces)
npm run build -w @openvend/contract
cd server
DATABASE_URL=postgres://... SECRET_KEY=$(openssl rand -base64 48) UPLOAD_DIR=./data NODE_ENV=development npm run dev
```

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
  inventory/           matcher, importer, sales/delist rules, photos, alerts
  jobs/                queue, job service (apply results/failures), runner, scheduler
  marketplaces/
    registry.ts        descriptors and server adapters
    ebay/              OAuth, Trading + Fulfillment API client, mapping, adapter
  routes/              REST endpoints
  http/                auth hooks, DTOs
test/                  vitest, against a real Postgres
```
