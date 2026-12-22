# Architecture

```
 phone / web app ──REST──▶ ┌──────────────────────────┐ ◀──REST── browser worker (Playwright, LAN)
                           │ server (Fastify, TS)     │ ◀──REST── browser extension (planned)
                           │  inventory · jobs · API  │
                           │  eBay adapter (in-proc)  │ ──HTTPS──▶ eBay APIs
                           └────────────┬─────────────┘
                                        │
                                    Postgres
```

- **server/**: REST API, inventory rules, job queue, scheduler, and the adapters that run
  against official APIs (eBay). OpenAPI spec at `/api/docs/json`, UI at `/api/docs`.
- **packages/contract/**: the job contract and adapter interface, shared by the server,
  the browser worker and the extension. Zod schemas, so every side validates the same way.
- Workers never accept connections. They poll the server for jobs over HTTP.

## Decisions

| | Choice | Why |
|---|---|---|
| Framework | Fastify 5 + zod (`fastify-type-provider-zod`) | Small and fast. Zod schemas validate requests and generate the OpenAPI spec the Flutter client is generated from. NestJS (Immich's choice) brings DI and decorators we don't need at this size. |
| Database | Postgres via Kysely, SQL migrations compiled into the server | Typed queries without an ORM's model layer. Migrations run on start. |
| Queue | A `job` table with `FOR UPDATE SKIP LOCKED` leases | Most work is claimed by external workers over HTTP, so the queue has to be an HTTP-visible table anyway. pg-boss would add a second job model; BullMQ would add Redis. One Postgres, no extra service. |
| License | AGPL-3.0 | A modified hosted OpenVend must share its source. |

## Data model

| Table | What |
|---|---|
| `item` | One physical item (or identical stack via `quantity`): title, description, price, cost, SKU, condition, brand, size, category, status `draft/active/sold/archived`. |
| `photo` | Item photos on the uploads volume. Imported photos start with `source_url` and are downloaded by a `fetch_photo` job. |
| `marketplace_account` | A seller account on one marketplace. OAuth tokens sealed in `credentials`; browser-session marketplaces store nothing here. Status `connected/needs_auth/paused`. |
| `listing` | An item's listing on one account: external id, URL, status, price, last normalized snapshot (`data`). `link_state`: `linked` (has `item_id`), `review` (imported, waiting for a human, with `match_candidates`), `ignored`. `delist_requested_at` marks listings OpenVend wants gone. |
| `sale_event` | One sale: order and line id (unique per account, so reports are idempotent), quantity, price, date, source `api/worker/manual`. No buyer data. |
| `job` | Queue (below). |
| `import_run` | Stats of each import. |
| `alert` | Things a human should see: `auth_required`, `checkpoint`, `import_review`, `delist_failed`, `manual_delist`, `double_sale`, `unmatched_sale`, `sale_cancelled`, ... The hook for push notifications. |
| `worker` | Registered workers: hashed token, optional account scope, last seen. |
| `app_user`, `session` | Household users; everyone shares one inventory. |

## The core loop

1. A sale arrives: an eBay order (`check_sales`), a listing that a worker reports as sold,
   or *Mark sold* in the app.
2. The sale is recorded (idempotently) and the item's quantity goes down.
3. At zero the item is sold, and every other live listing of that item gets a `delist`
   job, routed to the server (eBay) or to workers (Facebook, ...). Marketplaces without an
   adapter get a `manual_delist` alert instead.
4. Delist results end the listing, or, if it turns out to have sold there too, raise
   `double_sale`.

## Jobs

`job` rows have a `type`, an `executor` (`server` or `worker`), a JSON payload, and a
lease. Marketplace job types, identical for every adapter:

| Type | Payload | Result |
|---|---|---|
| `import_listings` | `accountId`, `knownExternalIds` | `listings: ExternalListing[]`, `complete` |
| `check_sales` | `accountId`, `since`, `activeExternalIds` | `sales: ExternalSale[]`, `statusUpdates[]`, `checkedUntil` |
| `delist` | `accountId`, `listingId`, `externalId`, `url`, `reason`, `extra` | `outcome: ended / already_ended / sold` |

Payload fields that must be fresh (known listing ids, the sales window) are filled in when
the job is claimed. Schemas: `packages/contract/src/jobs.ts`.

Failures carry a code. `transient` and `rate_limited` retry with exponential backoff
(30 s × 4ⁿ, max 6 h, 5 attempts). `auth_required` and `checkpoint` set the account to
`needs_auth` / `paused`, raise an alert, and put the job back to wait: nothing runs on
that account until a human logs in again and resumes it. Leases expire after 5 minutes
(workers) or 10 (server) unless extended, so a crashed worker doesn't strand jobs.

The scheduler queues `check_sales` and `import_listings` per connected account at each
marketplace's pace (eBay: sales 10 min, import 6 h; Facebook: 4 h and 24 h), overridable
per account. Everything is deduplicated, so several server instances are safe.

## Worker protocol

Workers authenticate with a token from `POST /api/workers` (`ovw_...`), optionally limited
to certain accounts.

```
POST /api/worker/jobs/claim      { capabilities: [{ marketplace, jobTypes }], waitSeconds }
                                 → 200 ClaimedJob | 204
POST /api/worker/jobs/:id/heartbeat  { extendSeconds }
POST /api/worker/jobs/:id/complete   { result }     (validated against the job type's schema)
POST /api/worker/jobs/:id/fail       { error: { code, message, retryable?, retryAfterSeconds? } }
```

At most one worker job runs per account at a time: one browser profile, one session, no
parallel tabs that look like a bot.

## Adapters

`packages/contract/src/adapter.ts`:

```ts
interface MarketplaceDescriptor {
  id: string; displayName: string;
  executor: 'server' | 'worker';
  jobTypes: MarketplaceJobType[];
  salesPollMinutes: number; importPollMinutes: number;
  auth: 'oauth' | 'browser_session';
}

interface MarketplaceActions<Ctx> {
  importListings?(ctx: Ctx, p: ImportListingsPayload): Promise<ImportListingsResult>;
  checkSales?(ctx: Ctx, p: CheckSalesPayload): Promise<CheckSalesResult>;
  delist?(ctx: Ctx, p: DelistPayload): Promise<DelistResult>;
}
```

`Ctx` is runtime-specific: an API client in the server, a Playwright page in the worker, a
content-script bridge in the extension. The verbs and shapes are the same everywhere, so
the server doesn't care who did the work, and a marketplace can move from worker to API
(or the reverse) without touching inventory logic.

- Server adapters (`server/src/marketplaces/<id>/`) implement `ServerAdapter`: the verbs
  plus `context(account)`.
- Worker marketplaces only register a descriptor in the server
  (`server/src/marketplaces/registry.ts`); their code lives with the worker.

## Import matching

`server/src/inventory/matcher.ts`. Exact SKU match (case-insensitive, any item status)
links automatically. Otherwise items are scored on title token overlap (Sørensen-Dice,
reseller filler words like *NWT*, *EUC*, *vintage* dropped), brand, size and price. Scores
≥ 0.5 go to review with the top three candidates; below that, a new item is created.
Fuzzy matches never link on their own, because a wrong link turns into a wrong delist.
