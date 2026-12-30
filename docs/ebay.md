# eBay integration

OpenVend talks to eBay through eBay's official APIs, with a developer keyset that **you**
create. There is no shared OpenVend keyset: every self-hosted server brings its own, so
your tokens never pass through anyone else.

What it does:

| | API | Calls |
|---|---|---|
| Import active listings | Trading API | `GetMyeBaySelling` (ActiveList, 200 per page), then `GetItem` for listings OpenVend hasn't seen yet (photos, description, item specifics) |
| Detect sales | Fulfillment API | `getOrders` filtered by `lastmodifieddate`, every 10 minutes |
| Delist when an item sold elsewhere | Trading API | `GetItem` (did it sell on eBay meanwhile?), then `EndFixedPriceItem` or `EndItem` with reason `NotAvailable` |
| Create a listing | Media API, Trading API | `create_image_from_file` per photo, then `AddFixedPriceItem` |
| Categories, item specifics, conditions | Taxonomy and Metadata APIs | `get_category_suggestions`, `get_item_aspects_for_category`, `get_item_condition_policies` |
| Shipping, payment and return policies | Account API | `fulfillment_policy`, `payment_policy`, `return_policy`, `program/opt_in` |
| Shipping services | Trading API | `GeteBayDetails` |
| Identify the account | Trading API | `GetUser` |

The Trading API is used for listings because it sees **every** listing on the account. The
newer Inventory API only sees listings that were created through it, so it can't import
or end listings made on ebay.com or in the eBay app.

Rough call volume for one account: ~150 `getOrders` calls a day, plus one or two
`GetMyeBaySelling` pages every 6 hours, plus one `GetItem` per new listing and two calls
per delist. The default Trading API limit is 5,000 calls a day.

## 1. Create a developer account

1. Go to <https://developer.ebay.com> and join the Developers Program. Use your own email.
   This is the *developer* account; it is separate from the seller account(s) OpenVend
   will manage. The seller only appears later, on eBay's consent screen.
2. Wait for the activation email. It can take up to a business day.

## 2. Create keysets

1. Open **Hi <you> → Application Keys** (<https://developer.ebay.com/my/keys>).
2. Enter an application title, e.g. `OpenVend`.
3. Create a **Sandbox** keyset and a **Production** keyset. Each has:
   - **App ID** (Client ID) → `EBAY_CLIENT_ID`
   - **Cert ID** (Client Secret) → `EBAY_CLIENT_SECRET`. Treat it like a password.
   - **Dev ID**: not used by OpenVend.

Start with Sandbox. Production comes after the next step.

## 3. Marketplace Account Deletion (Production keyset)

eBay disables a Production keyset ("Non Compliant") until you subscribe to Marketplace Account
Deletion notifications or are exempted from them. [eBay's rules](https://developer.ebay.com/marketplace-account-deletion)
exempt only applications that don't persist **any** eBay data. OpenVend keeps your listings and, from
orders, the order id, line id, eBay item id, quantity, price and date. So subscribe rather than claim
the exemption. It keeps no buyer names, usernames, addresses or messages (see
`src/marketplaces/ebay/mapping.ts`).

eBay has to reach this one address over HTTPS. If a login such as Cloudflare Access guards your
server, let `/api/marketplaces/ebay/account-deletion` through without it. OpenVend has the endpoint:

1. Pick a verification token: 32 to 80 characters, letters, digits, `_` and `-`.
2. Set in `.env`:
   ```
   EBAY_DELETION_VERIFICATION_TOKEN=<token>
   EBAY_DELETION_ENDPOINT=https://<your-host>/api/marketplaces/ebay/account-deletion
   ```
   The endpoint value must match exactly what you enter on eBay; it is part of the
   challenge hash.
3. On the eBay page enter the same endpoint and token, and an alert email. eBay sends a
   challenge (`GET ?challenge_code=...`); OpenVend answers with
   `sha256(challengeCode + verificationToken + endpoint)`. Notifications (`POST`) are
   acknowledged with `204`. There is nothing to delete because no buyer data is kept.

## 4. Create a RuName (redirect)

eBay's OAuth uses a "RuName" instead of a redirect URL. Create one per environment:

1. **Application Keys → User Tokens** (link next to the keyset's Client ID).
2. **Get a Token from eBay via Your Application → Add eBay Redirect URL.**
   Confirm the legal address form if asked.
3. Fill in:
   - **Display title:** `OpenVend` (shown on the consent screen).
   - **Privacy policy URL:** required. You can use
     `https://github.com/cirkuitnet/openvend/blob/main/PRIVACY.md`.
   - **Auth accepted URL:** either
     - `https://<your-host>/api/marketplaces/ebay/oauth/callback`, if the browser you sign
       in with can reach OpenVend over HTTPS (any reverse proxy with a certificate, even a
       LAN-only host name), or
     - leave eBay's default. After consent you land on an eBay "thank you" page; copy that
       page's URL and paste it into OpenVend (see step 6).
   - **Auth declined URL:** same choice (eBay's default is fine).
   - Turn on **OAuth Enabled**, then save.
4. Copy the RuName (looks like `Your_Name-YourApp-OpenVe-abcde`) → `EBAY_RUNAME`.

## 5. Configure the server

In `.env` (see `.env.example`):

```
EBAY_ENV=sandbox            # or production; keys and RuName must be from the same one
EBAY_CLIENT_ID=...
EBAY_CLIENT_SECRET=...
EBAY_RUNAME=...
# EBAY_SITE_ID=0            # Trading API site: 0 = US, 3 = UK, 2 = Canada, 15 = Australia, 77 = Germany
# EBAY_CURRENCY=USD
```

Restart: `docker compose up -d`. eBay now has a **Connect** button under **Marketplaces**.

### OAuth scopes

OpenVend asks the seller to grant these. They are standard on every keyset; there is
nothing to request from eBay.

| Scope | Why |
|---|---|
| `https://api.ebay.com/oauth/api_scope` | Base scope; Trading API calls with an OAuth token |
| `https://api.ebay.com/oauth/api_scope/sell.inventory` | Uploading photos for new listings |
| `https://api.ebay.com/oauth/api_scope/sell.account` | Reading, adding and changing business policies |
| `https://api.ebay.com/oauth/api_scope/sell.fulfillment` | Reading orders: sale detection |

Trading API calls send the OAuth user token in the `X-EBAY-API-IAF-TOKEN` header.

## 6. Connect the seller account

The seller (not the developer) signs in on eBay's consent page.

1. In OpenVend, open **Marketplaces**, press **Connect** next to eBay, then **Sign in on
   eBay**. Sign in **as the seller**. In Sandbox, sign in as a sandbox test user, not your
   real eBay account. (API: `POST /api/marketplaces/ebay/connect` returns the
   `authorizeUrl`.)
2. Accept.
   - With the callback URL configured, eBay reports back on its own and the dialog in
     OpenVend closes.
   - With eBay's default page, copy the URL of the page you land on, paste it into the
     dialog and press **Finish**. A bare authorization code works too. Codes expire after
     about 5 minutes. (API: `POST /api/marketplaces/ebay/oauth/complete` with
     `{ "response": "<url>" }`.)
3. OpenVend stores the tokens encrypted (AES-256-GCM with a key derived from
   `SECRET_KEY`), then queues an import and a sale check.

Access tokens last two hours and are refreshed automatically. The refresh token lasts
about 18 months; when it expires, or the seller revokes access, the account switches to
`needs_auth`, an `auth_required` alert appears, and pending jobs wait until you connect
again (same flow; the existing account is updated, not duplicated).

## Import

An import pulls every active listing and reconciles it with the inventory:

| Listing | What happens |
|---|---|
| Already tracked | Title, price, quantity and status are refreshed. A change to *sold* is recorded as a sale. |
| New, its SKU (eBay "Custom label") matches an item's SKU | Linked to that item. If the item has no photos, the listing's photos are added; empty fields (description, price, condition, brand, size, category) are filled in. Nothing the item already has is overwritten. |
| New, looks like an existing item (title, brand, size, price) | Waits in **Review** with up to three items it may be. Its cover photo is compared too. Nothing is linked until you say so: a wrong link would later delist the wrong item. |
| New, matches nothing | A new item is created from it, with photos downloaded in the background. |
| Tracked as active, missing from a complete import | Marked ended. |

**Review** shows both photos next to each other, one row per match. Rows with the same photo are ticked,
those with only a similar title are not. **Link** links everything ticked, and fills in missing photos and
details the same way. **Different** keeps the two apart: the next item it may be comes up, and after the
last one the listing becomes an item of its own. Tap a row to see more, choose another item or ignore the
listing. Through the API: `GET /api/matches`, `POST /api/matches/link`, `POST /api/matches/different` and
`POST /api/listings/:id/ignore`.

Imports run when an account is connected, every 6 hours, and on demand
(`POST /api/accounts/:id/import`). To get exact links across marketplaces, give items a
SKU in OpenVend and use the same value as the Custom label on eBay.

## Creating listings

A newly connected account lists **Only items I pick**: switch eBay on for an item and it goes up. To have
new items go up by themselves, set **List items on eBay** to **Automatically** in the account's settings
under **Marketplaces**. Items that were there before, or came in from another marketplace, still stay off
eBay until someone picks them, or agrees to list the imported ones too. Nothing goes up before these are chosen in
the same settings:

- a **shipping**, **payment** and **return policy**. These are eBay's business policies. Pick one
  the account has, a ready-made one, or make your own; see below.
- the **ZIP code** the items ship from.

Until they are, a `posting_setup` alert says so. It comes up when the account is connected or its
settings are saved, and goes away once everything is chosen or listing is switched off.

**Policies** live on eBay, not in OpenVend. Adding one in the settings creates it in the seller's account.
If the account doesn't use business policies yet, OpenVend switches them on first, which eBay says can take up
to a day. Changing one also changes the live listings that use it, except those with bids or sales: they stay
on a copy that eBay makes. OpenVend can change a policy with one domestic shipping service, or with
the same returns everywhere; what it doesn't ask about, like international shipping, stays as it is.
Anything else, and deleting, is for eBay's own page, which is linked.

A shipping policy that charges by weight needs a weight on every item.

Each item can have **eBay details**: category, condition, item specifics and packaged weight.
What nobody filled in, OpenVend takes from the item's own fields and eBay's category suggestion
when the item goes up. If eBay requires something neither one says, the item isn't listed and
shows up under **To fix** with what is missing.

With a model connected under [AI features](ai.md), it reads the item's text and photos and fills in the
rest: the category, what eBay asks, and an estimate of the packed weight, rounded up. What it wrote is
marked. A required answer that is only a guess, such as a brand it couldn't read, isn't listed: the item
waits under **To fix**, and **Fill in** opens the form with the guess ready to check. Correct the item's
own brand or size and that goes before what the model found. The weight only matters with a shipping
policy that charges by weight, so check it there.

Clothes and shoes need a size from eBay's own list, because eBay blocks listings with any other. The usual
spellings are matched ("medium" becomes M); for the rest, someone picks one.

Listings are Buy It Now and stay up until they sell or are ended. Up to 24 photos go along, except those
eBay finds too small (under 500 pixels on the longest side), resized
and without their metadata, such as where they were taken. When and how many go up is described
under "Putting items up" in [architecture.md](architecture.md).

**Never twice.** Each item has one fixed `UUID` per account. If an answer from eBay gets lost and the
job runs again, eBay refuses the second listing (error 488) and names the first, which OpenVend then
tracks. The item's id also travels in `ApplicationData`, which only the seller sees, so an import
links a listing to its item even if the answer never came. For the same reason OpenVend doesn't
relist an item whose listing has ended: relist it on eBay, and the next import picks it up.

**Selling limits.** When the account reaches eBay's monthly limit, posting waits a day, tries again,
and raises a `post_limit` alert.

## Sales and delisting

Every 10 minutes OpenVend reads orders modified since the last check (with a 15 minute
overlap; sales are idempotent per order line). A new order line for a tracked listing:

1. records a sale event,
2. decrements the item's quantity, and when it reaches zero marks the item sold,
3. queues a delist job for every other live listing of that item (eBay jobs run in the
   server, Facebook and other browser marketplaces in the worker).

When a delist job on eBay runs, OpenVend first checks the listing. If it already sold on
eBay too, nothing is ended and a `double_sale` alert is raised.

### Unpaid and cancelled orders

An order the buyer hasn't paid for yet (`orderPaymentStatus` `PENDING` or `FAILED`) still
counts as a sale, so the item comes down everywhere else and can't sell twice. The app shows
it as **Awaiting payment** until eBay reports it paid.

When eBay reports the order cancelled, OpenVend puts the item back:

1. adds back the quantity the sale took, and sets a sold item back to active,
2. calls off delist jobs that haven't run yet,
3. raises a `sale_cancelled` alert that names the marketplaces it already came down from, so
   you can relist there. Where OpenVend had asked you to take a listing down by hand, it can't
   tell whether you did: the alert says to relist there only if you took it down, and the
   listing's take-down request is cleared. OpenVend doesn't relist by itself: the item may have been sold in
   person or damaged in the meantime. An archived item is left alone.

To have eBay cancel unpaid orders for you, turn on automatic cancellation under
"Preferences for items awaiting payment" in eBay's selling preferences. eBay then cancels after
the days you choose (4 or more), and it relists single-quantity Buy It Now listings by itself;
the next import links the relisted copy back to the item by SKU. Requiring immediate payment on
Buy It Now listings avoids most unpaid orders in the first place.

For a sale eBay never cancels (a no-show local buyer, a hand-recorded sale), use **Make
available again** on the sale in the item page (`POST /api/sales/:id/cancel`). It does the same
three steps.

## Sandbox notes

- Register two sandbox test users in the developer portal (a seller and a buyer), then
  list a few items on <https://sandbox.ebay.com> as the seller. Buy one as the buyer to
  try sale detection.
- Creating listings needs business policies on the sandbox seller too.
- The sandbox's category suggestions are placeholders. Type a category number instead.
- The sandbox is slower and flakier than production and sometimes returns stale data.
  Transient failures retry with backoff (30 s, 2 min, 8 min, ...).

## Limitations

- **Quantity across marketplaces.** Selling one of several identical units decrements the
  item but doesn't yet update the quantity on the other marketplaces; delisting happens
  when the item sells out.
- **Listings created through the Inventory API** (by other tools) may refuse Trading API
  `End*` calls. The job then fails with a `delist_failed` alert, and you end it by hand.
- **Edits.** Changing an item doesn't change a listing that is already up.
- **Buy It Now only.** No auctions and no listings with variations.
- **Site.** One Trading API site per server (`EBAY_SITE_ID`). Order reading covers all
  sites.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `eBay is not configured` (503) | `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET` or `EBAY_RUNAME` missing |
| Consent page: "invalid redirect_uri" / "unauthorized_client" | RuName from the other environment, or OAuth not enabled on the RuName |
| `invalid_grant` when connecting | The code expired (≈5 min) or was used already; connect again |
| Account `needs_auth` | Refresh token expired or revoked, or Trading error 931/932; connect again |
| Production calls fail with "Non Compliant" | Step 3 not done |
| "eBay is switching on business policies" | The seller just opted in, which can take eBay up to a day |
| No ready-made shipping policies | eBay's list of shipping services didn't load, or the eBay site isn't a US one |
| Jobs `rate_limited` | Trading error 518 (daily call limit) or HTTP 429; they retry later |
