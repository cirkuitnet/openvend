# Mercari

Mercari has no API for sellers in the US, so OpenVend uses it through the [browser worker](worker.md): a real
browser that is signed in as you.

## Connect

1. In the web app: **Marketplaces → Mercari → Connect**, then **Continue**.
2. The worker's browser appears in the page. Sign in with your email, your password and the code Mercari
   sends you. The window closes by itself once your listings show, and the first import starts.

**If you sign in to Mercari with Google, Apple or Facebook**, give the account a password first: on
mercari.com, choose **Forgot password?** on the login page and use the email address of that account. You
keep signing in the old way everywhere else. Google often blocks sign-in in a browser that a program controls,
and this way your Google account never gets near the worker. If you use the Google button anyway, OpenVend
signs Google out of the worker's browser once you're in.

If Mercari signs you out later, the account shows **Sign in again**. If it wants a security check, the
account pauses until you have opened that window and passed it.

## What it does

| | |
|---|---|
| Import listings | Yes. Opens **My listings** page by page and reads what Mercari's own page loads. Mercari counts its lists, so OpenVend knows it has seen every listing and can tell when one is gone. |
| Detect sales | Yes, every hour outside the quiet hours. Reads the orders that are in progress and the finished ones. Each sale has Mercari's order number, so it is counted once. |
| Take a listing down | Yes: when its item sells elsewhere, and when you take it down in OpenVend. It clicks **Deactivate** on the listing's edit page, then looks at the listing again to see that it is inactive. You can undo that on Mercari with **Activate**. OpenVend never deletes a listing. |
| Copy details | Yes. Opens each listing's own page once and copies the description, condition, brand, size, category and all photos into the item, where the item has none yet. Up to 50 a day, ten at a time. |
| Create listings | Not built yet. |

"Deactivate" is the only thing it clicks on Mercari. Who bought something never leaves Mercari's page.

A take-down for an item that sold elsewhere doesn't wait: it runs at night too, and ahead of imports and
sales checks, because every sale on Mercari is a paid order. If the listing has a buyer by then, OpenVend
leaves it alone and tells you that two buyers may be waiting. Switch take-downs off under
**Marketplaces → Mercari → Settings → Take down listings**, and you get an alert with a link instead.

## Going easy on Mercari

Mercari's terms don't allow automated access. OpenVend opens the same few pages you would, a few seconds
apart, and stops for hours when Mercari shows a security check, a warning or "too many requests". Using it
is your decision, and your account's risk.

- One account per person is Mercari's rule, so there is no throwaway account to try things with.
- Quiet hours (11 PM to 7 AM unless you change them) apply to imports and sales checks.
- At most 50 listings a day are opened for their details, a few seconds apart. Take-downs count toward that.
- At most 20 take-downs a day, two minutes apart, unless you change that.
- The worker needs to be in the US, without a VPN: Mercari turns visitors from elsewhere away.

## Develop

The tests use a stand-in (`worker/src/marketplaces/mercari/stand-in.ts`) that has the sign-in and the lists as
the real site has them: paged, and loaded by the page with a token that only the page has. It has a
listing's own page and its edit page with Deactivate, Delete and Update too. A server in
[dev mode](dev-mode.md) runs that stand-in on port 2293. Its home page can buy a listing.
