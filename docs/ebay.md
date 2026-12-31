# eBay

OpenVend uses eBay's official APIs, with a developer keyset that **you** create. No keyset is shared, so your tokens
never pass through anyone else.

| What | How |
|---|---|
| Import active listings | Every 6 hours. Trading API: `GetMyeBaySelling`, then `GetItem` for new listings |
| Detect sales | Every 10 minutes. Fulfillment API: `getOrders` |
| Take down what sold elsewhere | Trading API: `GetItem` to see if it sold on eBay too, then `EndFixedPriceItem` or `EndItem` |
| Create listings | Media API for photos, then Trading API: `AddFixedPriceItem` |
| Categories, item specifics, conditions | Taxonomy and Metadata APIs |
| Shipping, payment and return policies | Account API; shipping services from Trading API: `GeteBayDetails` |

Listings go through the Trading API because it sees every listing on the account. The newer Inventory API only sees those
created through it. The default limit of 5,000 Trading calls a day is far more than one account needs.

## 1. Create a developer account

Join the Developers Program at <https://developer.ebay.com>. This account is separate from the seller account OpenVend will
manage. Activation can take a business day.

## 2. Create keysets

Under [Application Keys](https://developer.ebay.com/my/keys), enter an application title (`OpenVend`) and create a **Sandbox**
and a **Production** keyset. From each you need:

- **App ID** (Client ID) → `EBAY_CLIENT_ID`
- **Cert ID** (Client Secret) → `EBAY_CLIENT_SECRET`. Treat it like a password.

To try things without real listings, start with Sandbox and skip step 3.

## 3. Marketplace Account Deletion (Production only)

eBay disables a Production keyset ("Non Compliant") until you subscribe to its account deletion notices.
[Only applications that store no eBay data at all](https://developer.ebay.com/marketplace-account-deletion) are exempt.
OpenVend stores your listings and orders, though nothing about buyers, so subscribe:

1. Pick a verification token: 32 to 80 letters, digits, `_` and `-`.
2. Set in `.env`, then run `docker compose up -d`:
   ```
   EBAY_DELETION_VERIFICATION_TOKEN=<token>
   EBAY_DELETION_ENDPOINT=https://<your-host>/api/marketplaces/ebay/account-deletion
   ```
3. On eBay's page, enter exactly the same endpoint and token, and an email address for problems. eBay checks the address at
   once.

eBay has to reach that address over HTTPS. If a login such as Cloudflare Access guards your server, let this one path
through. OpenVend only acknowledges the notices: there is no buyer data to delete.

## 4. Create a RuName (redirect)

eBay uses a "RuName" instead of a redirect URL. Create one per environment:

1. Under **Application Keys → User Tokens**, choose **Get a Token from eBay via Your Application → Add eBay Redirect URL**.
   Confirm the legal address form if asked.
2. Fill in:
   - **Display title:** `OpenVend`
   - **Privacy policy URL:** `https://github.com/cirkuitnet/openvend/blob/main/PRIVACY.md`, or your own
   - **Auth accepted URL:** `https://<your-host>/api/marketplaces/ebay/oauth/callback` if your browser can reach OpenVend
     over HTTPS. Otherwise leave eBay's default, and paste the page's address into OpenVend in step 6.
   - **Auth declined URL:** eBay's default is fine.
   - Turn on **OAuth Enabled**, then save.
3. Copy the RuName (like `Your_Name-YourApp-OpenVe-abcde`) → `EBAY_RUNAME`.

## 5. Configure the server

In `.env`:

```
EBAY_ENV=sandbox            # or production; keys and RuName must be from the same one
EBAY_CLIENT_ID=...
EBAY_CLIENT_SECRET=...
EBAY_RUNAME=...
# EBAY_SITE_ID=0            # 0 = US, 3 = UK, 2 = Canada, 15 = Australia, 77 = Germany
# EBAY_CURRENCY=USD
```

Run `docker compose up -d`. eBay now has a **Connect** button under **Marketplaces**.

The seller will be asked for these OAuth scopes. Every keyset has them.

| Scope | Why |
|---|---|
| `https://api.ebay.com/oauth/api_scope` | Trading API |
| `https://api.ebay.com/oauth/api_scope/sell.inventory` | Uploading photos |
| `https://api.ebay.com/oauth/api_scope/sell.account` | Reading, adding and changing business policies |
| `https://api.ebay.com/oauth/api_scope/sell.fulfillment` | Reading orders, to detect sales |

## 6. Connect the seller account

1. Under **Marketplaces**, choose **Connect** next to eBay, then **Sign in on eBay**. Sign in as the **seller**, or in Sandbox as a
   sandbox test user.
2. Accept. With your own callback URL, OpenVend's dialog closes by itself. With eBay's default page, copy the address of the
   page you land on into the dialog and choose **Finish**. The code in it lasts about five minutes.

OpenVend stores the tokens encrypted with `SECRET_KEY` and starts an import. After about 18 months, or when the seller revokes
access, an alert asks you to connect again. Work waits until then.

## Import

| Listing | What happens |
|---|---|
| Already known | Title, price, quantity and status are updated. *Sold* is recorded as a sale. |
| New, its Custom label matches an item's SKU | Linked to that item. Fills in what the item lacks. |
| New, looks like an existing item | Waits in **Review**. Nothing is linked until you say so. |
| New, matches nothing | Becomes a new item. |
| Missing from a complete import | Marked ended. |

**Review** shows both photos side by side. Rows with the same photo are ticked, those with only a similar title aren't.
**Link** links what is ticked. **Different** keeps the two apart. Tap a row to choose another item or ignore the
listing.

For exact links between marketplaces, use an item's SKU as the Custom label on eBay.

## Creating listings

Nothing goes up until you switch eBay on for an item. To have new items go up by themselves, set **List items on eBay** to
**Automatically** in the account's settings.

First choose in the same settings:

- a **shipping**, a **payment** and a **return policy**: one the account has, a ready-made one, or your own
- the **ZIP code** the items ship from

**Policies live on eBay.** Adding one creates it in the seller's account. If the account doesn't use business policies yet,
OpenVend switches them on, which can take eBay a day. Changing one changes the live listings that use it, except those with
bids or sales. Complex policies, such as those with several shipping services, and deleting are for eBay's own page.

**eBay details** on an item hold its category, condition, item specifics and packed weight. OpenVend fills in what it can from
the item and eBay's category suggestion. With [AI features](ai.md) on, it also reads the photos and estimates the weight. What eBay requires
and nobody knows, or the AI only guessed, waits for you under **To fix**.

- **Weight** is needed if your shipping policy charges by weight. Check an estimate before you rely on it.
- **Size** of clothes and shoes has to be one from eBay's list. Usual spellings are matched: "medium" becomes M.
- **Photos**: up to 24. eBay refuses those under 500 pixels on the longest side, so they are left out.

Listings are Buy It Now and stay up until they sell or are ended.

**Never twice.** Each item has a fixed `UUID` per account, so eBay refuses a second listing and names the first. OpenVend
doesn't relist an item whose listing ended. Relist it on eBay, and the next import picks it up.

**Selling limits.** At eBay's monthly limit, OpenVend raises an alert and tries again a day later.

When and how many go up: [Putting items up](architecture.md#putting-items-up).

## Sales

A new order reduces the item's quantity. At zero, the item is sold and comes down everywhere else. If something sold on another
marketplace turns out to have sold on eBay too, nothing is ended and an alert tells you.

**Unpaid orders** count as sales, so the item can't sell twice. The app shows **Awaiting payment** until eBay reports it
paid.

**Cancelled orders** put the item back for sale. An alert names the marketplaces where you may want to relist it; OpenVend
doesn't do that by itself, since the item may be gone or damaged.

For a sale eBay never cancels, such as a no-show, choose **Make available again** on the sale in the item's page.

To avoid unpaid orders, require immediate payment on Buy It Now listings, or turn on automatic cancellation in eBay's
selling preferences.

## Limitations

- Selling one of several identical units doesn't update the quantity on the other marketplaces. They come down when the item
  sells out.
- Changing an item doesn't change listings that are already up.
- No auctions and no listings with variations.
- One eBay site per server (`EBAY_SITE_ID`).
- Listings that another tool made through the Inventory API may refuse to end. You then get an alert.

## Sandbox notes

- Register two test users in the developer portal, a seller and a buyer. List items on <https://sandbox.ebay.com> as the seller, and
  buy one as the buyer to try sale detection.
- The sandbox seller needs business policies too.
- Its category suggestions are placeholders. Type a category number instead.
- It is slower than production and sometimes returns old data.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `eBay is not configured` (503) | `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET` or `EBAY_RUNAME` is missing |
| Consent page: "invalid redirect_uri" or "unauthorized_client" | RuName from the other environment, or OAuth not enabled on it |
| `invalid_grant` when connecting | The code expired or was used already. Connect again. |
| "Non Compliant" | Step 3 isn't done |
| "Finish your seller sign-up on eBay first" | eBay wants more from the seller, such as a bank account. **Open eBay** leads there. Then choose **Try again**. |
| "eBay is switching on business policies" | Can take eBay up to a day |
| No ready-made shipping policies | eBay's list of shipping services didn't load, or the site isn't a US one |
| Jobs `rate_limited` | eBay's daily call limit. They retry later. |
