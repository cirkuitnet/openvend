# Architecture

```
 phone / web app ──REST──▶ ┌──────────────────────────┐
                           │ server (Fastify, TS)     │ ◀──REST── browser worker (Playwright, at home)
                           │  inventory · jobs · API  │ ◀──REST── browser extension (planned)
                           │  eBay adapter            │ ──HTTPS──▶ eBay APIs
                           └────────────┬─────────────┘
                                        │
                                    Postgres
```

- **app/**: the Flutter app. Its API client (`app/lib/api`) is generated from the server's OpenAPI spec.
- **server/**: REST API, inventory rules, job queue, scheduler, and adapters for official APIs. Spec at `/api/docs/json`.
- **worker/**: a real Chrome on a virtual display, for marketplaces without an API. It never accepts connections: it polls the
  server for jobs and holds one outgoing WebSocket for signing in. See [worker.md](worker.md).
- **packages/contract/**: jobs, results and the adapter interface as Zod schemas, so every side validates the same way.

## Decisions

| | Choice | Why |
|---|---|---|
| Framework | Fastify 5 + zod | Small and fast. The same schemas validate requests and generate the OpenAPI spec. |
| Database | Postgres, Kysely, migrations in code | Typed queries without an ORM. Migrations run on start. |
| Client | Flutter, Riverpod, go_router, `swagger_parser` | One codebase for web, iOS and Android. |
| Queue | A `job` table with `FOR UPDATE SKIP LOCKED` leases | External workers claim jobs over HTTP, so it has to be a table anyway. No Redis. |
| Web sign-in | HttpOnly session cookie, same origin | The app never holds a token in the browser. Other clients send the token as a bearer token. |
| Public servers | OpenVend's own login, with limits on wrong attempts | Phone apps can't get past a login page in front. See [remote-access.md](remote-access.md). |
| First admin | Setup code in the server log | Reaching the port isn't enough to claim a server. Derived from `SECRET_KEY`, so it needs no storage. |
| Marketplace sign-in | Chrome's screencast, drawn by the app | Works on phones and through the server's one port. noVNC needs its own port, password and page. |
| Built-in worker's token | On a volume only the two containers share | Nothing to copy, and the worker never gets `SECRET_KEY`. |

## Data model

Main tables (`server/src/db/schema.ts`):

| Table | What |
|---|---|
| `item` | One physical item, or identical ones via `quantity`. Status `draft/active/sold/archived`. |
| `tag`, `item_tag` | The household's own labels. Never sent to a marketplace. |
| `photo` | Photos on the uploads volume. `issues` says if one is dark or blurry, `fingerprint` recognizes the same picture. |
| `marketplace_account` | A seller account. OAuth tokens are sealed in `credentials`. `worker_id` is the worker whose browser holds the login. Status `connected/needs_auth/paused`. |
| `listing` | A listing on one account. `link_state`: `linked` to an item, `review` (waits for a person) or `ignored`. `delist_requested_at`: OpenVend wants it gone. `taken_down_at`: it came down for that, so "sold" there isn't a sale. |
| `item_marketplace` | What a person chose for one item on one account: on or off, own price and text, answers to what it asks, why posting failed. No row: the account's settings decide. |
| `sale_event` | One sale, unique per order line, so reports can repeat. `applied_quantity` is put back if the sale is cancelled. |
| `job`, `import_run`, `alert`, `worker` | The queue, statistics of imports, what a person should see, registered workers. |
| `item_answers` | What the AI answered of a marketplace's questions about an item, apart from what people chose. |
| `item_distinct`, `match_opinion` | Pairs a person, or the AI, called different. |
| `ai_settings`, `sku_settings`, `push_settings`, `login_provider` | Settings, at most one row each. Keys are sealed. |
| `push_device` | Phones that get [notifications](notifications.md). |
| `server_mode` | Whether this database belongs to a [dev instance](dev-mode.md). |
| `app_user`, `session` | Household users. Everyone shares one inventory. |

## The core loop

1. A sale arrives: an order, a listing a worker reports as sold, or *Mark sold* in the app.
2. The sale is recorded once and the item's quantity goes down.
3. At zero the item is sold, and every other live listing gets a `delist` job. Where that isn't possible or is switched off, a
   `manual_delist` alert asks a person.
4. The job ends the listing, or raises `double_sale` if it sold there too.

## Jobs

Marketplace jobs are the same for every adapter. Payloads and results: `packages/contract/src/jobs.ts`.

| Type | Does |
|---|---|
| `import_listings` | Reads what is up |
| `check_sales` | Reports orders, or listings that changed to sold |
| `delist` | Takes one listing down: `ended`, `already_ended` or `sold` |
| `post_listing` | Puts one item up |
| `read_details` | Opens listings to read what the list doesn't show |
| `renew_listings` | Moves old listings back up |

The server also has jobs of its own, such as `fetch_photo` and `push`.

- The scheduler queues jobs per account at the marketplace's pace, which the account's settings can change. Everything is
  deduplicated, so several server processes are safe.
- What must be fresh, such as known listing ids, is filled in when a job is claimed.
- **Leases** expire after 5 minutes (worker) or 10 (server) unless extended.
- **`transient` and `rate_limited`** retry: 30 s, 2 min, 8 min and so on, up to 6 h. 5 attempts, or 3
  for most browser jobs.
- **`auth_required` and `checkpoint`** stop the account and raise an alert. The job waits until a person has fixed it.

### Pacing

A descriptor with `pacing` gets limits (`server/src/jobs/pacing.ts`):

- **Quiet hours** only hand out jobs with priority 5 or more: a person asked for them, or they are urgent.
  With `salesChecksAtNight`, sales checks go on too.
- **Imports** ask for unsold listings only. Until `import_finished_at` is set, they can be split into daily parts
  (`listingsPerDay`). If a worker can't be sure it saw everything, it leaves out `confirmed`, and the account asks a person.
- **Details** (`server/src/inventory/details.ts`): each listing is opened once, `detailsPerVisit` at a time. Take-downs and
  posts use the same daily allowance, but are never held back by it.
- **Photos** download one at a time, `photoSeconds` apart, or an hour after the host answered 429.
- `/progress` applies part of a visit at once, so an interrupted one loses nothing.
- Pausing an account takes back its running jobs. The worker gets a 409 at its next call and closes the browser.
- With `urgentTakeDowns`, a listing that sold elsewhere comes down in quiet hours too. A visit that only reads is
  called off for it and starts again later.

### Renewing

`renew` in the descriptor holds the marketplace's rules: how old a listing has to be, how many a day and per visit, and `offers` if
it shows only so many at a time. `server/src/inventory/renew.ts` does the rest.

- What the marketplace says about a listing (`ExternalListing.renewal`) counts more than its age.
- What a person asked for goes first, in quiet hours too. With `autoRenew` on, the others get what is left of the day's
  limit.
- One that the marketplace refused rests for a day.

## Putting items up

The rules are in `server/src/inventory/posting.ts`. An adapter only implements `postListing`.

**Which items.** A new account lists only what a person picks. With `autoList` on, items people add are on for it too.
Items that came from another account follow only after a person agreed once (`listFromOthers`), since that can be a whole
inventory.

**When.** One at a time, spread over the posting hours up to the daily amount: what a person chose first, then the newest.
**List now** goes before everything and doesn't count toward the daily amount. An API then posts at once; a browser still waits
for the posting and quiet hours. Every form a browser opened counts toward the daily amount, also when the item stopped there.

**Lists seen only in the form**, like Mercari's sizes, come back from the worker as `offers` and are kept in `field_offer` for two
weeks. The next item is checked against them before it takes a visit.

**Ready.** The item is for sale and has a price, a photo and a title that fits. Imported ones without a
description wait until someone looked at them. An imported one first waits for its
details.

**Never twice.** An item stays back while:

- the account's first import isn't done
- a listing under review, or another item with the same photo, may be the same thing
- it was up there before

Right before the step that makes a listing public, a worker reports `publishing`, and the server says yes once per job.
Before that, a failed post is safe to repeat. After that it never is, unless the marketplace itself said that nothing went up
(`notUp`). An API whose repeats can't make a second listing says `safeToRepost`.

**Answers.** `answering.ts` has the AI answer what marketplaces ask about every item ahead of time. `withAnswers` in `answers.ts` is the
one place that puts its answers and a person's together, and `apart` takes them apart again when a form is saved. First counts what a
person chose, then the item's own fields, then the AI, then word rules. Names in `check` hold the item back until a person agreed: what the item
doesn't say itself (`proof.ts`), or answers from before its text changed (`answersNow`).

**To fix** (`server/src/inventory/to-fix.ts`) shows what keeps items back: something missing, or a post that failed.

| Failure | What happens |
|---|---|
| About the item (`unsupported`) | Tried again once the item changes |
| About the account (`accountUrl`) | The app links the page that settles it. Nothing else goes up there until **Try again**. |
| May be up | Nobody tries again until a person looked and answered (`POST /api/items/:id/settle`). In a browser, the account waits too. |
| Anything else | One **Try again** for all. In a browser, the account waits after three. |

## Many items at once

`server/src/inventory/bulk.ts` lists, takes down, renews and tags a selection: ids, or a search minus what was unticked. The app
first asks for a summary, which changes nothing.

- **List** switches items on. They wait in line like any other. Drafts and what is or was up are left out.
- **Take down** ends what OpenVend can end by itself and says how many stay up.

## Worker protocol

Workers authenticate with a token from `POST /api/workers`, optionally limited to certain accounts.

```
POST /api/worker/jobs/claim          { capabilities, waitSeconds } → 200 ClaimedJob | 204
POST /api/worker/jobs/:id/heartbeat  { extendSeconds }
POST /api/worker/jobs/:id/progress   part of a result, or { publishing: true } (409: don't)
POST /api/worker/jobs/:id/covers     first photos the browser had loaded anyway
GET  /api/worker/jobs/:id/photos/:photoId
POST /api/worker/jobs/:id/complete   { result }
POST /api/worker/jobs/:id/fail       { error }
```

One job runs per account at a time: one browser profile, one session.

## Live sign-in

Messages: `packages/contract/src/live.ts`. Server: `server/src/live/hub.ts`.

```
app ──WS /api/accounts/:id/sign-in──▶ server ◀──WS /api/worker/live── worker
      mouse, keys, size, ack ─────────────▶ ────────────────────▶ its Chrome
      status, pictures       ◀───────────── ◀──────────────────── screencast
```

- The app opens its socket, and the server hands it to a free worker. The next picture is sent when the app has drawn the last.
- When the worker sees that someone is signed in, it closes the browser so the session is on disk, and reports the user id.
  The server connects the account and queues an import.
- Signing in as a different user than before is refused, because the import would mix two accounts.
- A dropped app connection keeps the sign-in for 5 minutes. It ends after 30.
- State is in memory: with several server processes, both sockets must reach the same one.
- A worker lists its profiles when it connects, and deletes those of accounts that are gone.

## Login through a provider

Setup: [openid.md](openid.md). Code: `server/src/routes/oidc.ts`, `server/src/login/provider.ts`.

```
browser ─▶ /api/auth/oidc/login ─▶ provider ─▶ /api/auth/oidc/callback ─▶ session cookie, app
phone app ─▶ the same, in a browser window ─▶ code to the app ─▶ POST /api/auth/oidc/redeem ─▶ token
```

- State, nonce and PKCE verifier travel in a sealed cookie, which also ties the answer to the browser that asked.
- The phone app needs a secret to redeem its code, so the session token never passes through the browser.
- Users are matched by issuer and subject, and the first time by verified email address.

## Search and AI features

`server/src/inventory/search.ts` needs no AI. Every word has to match the start of a word in the item (a Postgres `tsvector`). If
nothing does, it shows similar spellings (`pg_trgm`).

[AI features](ai.md) are in `server/src/ai/`:

- Answers have to fit a schema. Home servers differ in what they support, so it asks for less before giving up.
- The model suggests. Only answers to eBay's questions are used without a person, and never a required one it guessed.
- "Search in your own words" turns the sentence into the app's normal filters. The model sees no items, so it can't make up
  results.
- A saved key is only used for the address it was saved with, and redirects aren't followed.

## Import matching

`server/src/inventory/matcher.ts` compares new listings with items:

- **Same SKU**: linked automatically.
- **Similar** (score 0.7 or more, from title words, brand, size, color and price): goes to review with the top three candidates.
  Fuzzy matches never link on their own, because a wrong link turns into a wrong take-down.
- **Anything else** becomes a new item.
- Another size, or another kind of thing in the title, never matches.
- Listings from one import are compared by exact title only: a shop is full of similar things.

`server/src/inventory/matches.ts` builds the Review screen from listings under review and [duplicates](#duplicates).

- Photos are compared by a 256-bit fingerprint (`photo-check.ts`). The same photo on more than three items counts as a stock
  photo.
- Rows start ticked when the photo is the same, on one item only, and nothing speaks against it, such as another size or an
  item that is already up on that account.
- With an AI connected, `second-look.ts` compares pairs that match by title only. It can only say that two things are
  different.

## Duplicates

`server/src/inventory/duplicates.ts` pairs items for sale that share a cover photo, or have the same title words and
price. A person merges them or says they are different.

## Adapters

An adapter implements the job types as methods (`MarketplaceActions` in `packages/contract/src/adapter.ts`): `importListings`,
`checkSales`, `delist`, `postListing`, `readDetails` and `renewListings`, each optional. Their context is an API client in the
server and a Playwright page in the worker. The shapes are the same, so the inventory doesn't care who did the work.

A `MarketplaceDescriptor` says everything else: name, job types, pace, limits for titles and prices, and what the marketplace
asks. Nothing outside its own folder knows a marketplace by name. `GET /api/marketplaces` hands the descriptors to the app, which draws its
menus and forms from them.

### Adding a marketplace

1. **Adapter**: `server/src/marketplaces/<id>/` for an API (`ServerAdapter`), or `worker/src/marketplaces/<id>/` for a browser
   (`BrowserAdapter`), with a line in `worker/src/marketplaces/index.ts`.
2. **Descriptor**: `server/src/marketplaces/<id>/`, registered in `server/src/app.ts`. `renew` is required: rules, or `null` if
   listings can't or needn't be renewed.
3. **Form**, if it asks about items: a `ListingForm` with the fields, and the answers the item already gives.
4. **For a browser**, also in the descriptor:
   - `pacing`. Set `urgentTakeDowns` so that what sold elsewhere comes down at night too.
   - `takeDown`: `any`, or `sold_only` if all it can do is mark a listing sold.
5. **For a browser**, a stand-in for tests and dev mode. If people can sign in with another site's account, `keepsCookie` in the
   adapter says which cookies to keep.
6. **Logo**: `app/images/marketplaces/<id>.png`, square, 128 pixels. Without one the app shows a small shop. The website's
   are in `site/img/logos/`.

What doesn't fit, like OAuth, gets its own widget in `app/lib/marketplaces/<id>/`, named in `special.dart`.

`server/test/marketplaces.test.ts` and `app/test/marketplaces_test.dart` do this with a marketplace that doesn't exist.
