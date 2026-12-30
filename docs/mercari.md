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
| When an item sells elsewhere | Tells you to take the listing down, with a link. |
| Take listings down, copy details, create listings | Not built yet. |

It clicks nothing and changes nothing on Mercari. Who bought something never leaves Mercari's page.

## Going easy on Mercari

Mercari's terms don't allow automated access. OpenVend opens the same few pages you would, a few seconds
apart, and stops for hours when Mercari shows a security check, a warning or "too many requests". Using it
is your decision, and your account's risk.

- One account per person is Mercari's rule, so there is no throwaway account to try things with.
- Quiet hours (11 PM to 7 AM unless you change them) apply to imports and sales checks.
- The worker needs to be in the US, without a VPN: Mercari turns visitors from elsewhere away.

## Develop

The tests use a stand-in (`worker/src/marketplaces/mercari/stand-in.ts`) that has the sign-in and the lists as
the real site has them: paged, and loaded by the page with a token that only the page has. A server in
[dev mode](dev-mode.md) runs that stand-in on port 2293. Its home page can buy a listing.
