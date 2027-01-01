# Mercari

Mercari has no API for sellers in the US, so OpenVend uses it through the [browser worker](worker.md): a real browser that
is signed in as you.

Mercari's terms don't allow automation. OpenVend keeps the load small and stops when Mercari objects, but the risk to your
account is yours.

## Connect

1. In OpenVend, choose **Marketplaces → Mercari → Connect**, then **Continue**.
2. The worker's browser appears in the page. Sign in with your email address, password and the code Mercari sends you. The
   window closes by itself, and the first import starts.

**Do you sign in to Mercari with Google, Apple or Facebook?** Give the account a password first: choose **Forgot password?** on
Mercari's login page and enter that account's email address. The old way keeps working everywhere else. Google often blocks
sign-in in the worker's browser. If it does work, OpenVend signs Google out there once you're in.

The worker has to be in the US, without a VPN. Mercari turns other visitors away.

If Mercari signs you out, the account shows **Sign in again**. After a security check it pauses until you have passed it.

## What it does

| | |
|---|---|
| Import listings | Once a day. Mercari counts its lists, so OpenVend knows when it has seen them all. |
| Detect sales | Every hour, at night too, from your orders. Each is counted once. |
| Copy details | Opens each listing once for its description, condition, brand, size, category and photos. Fills in only what the item lacks. |
| Take a listing down | Clicks **Deactivate**, then checks that the listing is inactive. **Activate** on Mercari undoes it. |
| Create listings | For the items you pick, with Mercari's own form. |

It never deletes or edits a listing, and stores nothing about buyers.

## Creating listings

Nothing goes up until you switch Mercari on for an item. To have new items go up by themselves, set **List items on
Mercari** to **Automatically** in the account's settings.

| | |
|---|---|
| Photos | The first 12 |
| Title | Up to 80 characters |
| Description | At least five words. Cut after 1,000 characters, at the end of a sentence where possible. |
| Price | Whole dollars, $1 to $2,000. Smart pricing is switched off, because it lowers your price by itself. |
| Category, condition | Taken from the item where that is clear. Categories are two levels deep, like "Home > Bedding". |
| Brand | Only if Mercari knows it by that name. Otherwise "No brand / Not sure". |
| Size | For clothing and shoes, one of Mercari's own, like "L (12-14)". "L" or "Large" is enough. OpenVend remembers the sizes of each category after its first visit, and asks for one before the next. |
| Shipping | The prepaid label Mercari suggests, paid by you. In the settings you can choose that the buyer pays, or your own label. It ships from the address in your Mercari account. |

What is missing or doesn't fit shows up under **To fix**.

OpenVend reads every field back before it clicks **List**. If the form looks different than expected, it stops and tells you.
It doesn't list an item with the same title as one of your newest listings.

**"You're almost done".** Mercari may want a card or Instant Pay on your account before it lists anything. Only you can add
that: start a listing on Mercari, finish that window, then choose **Try again** in OpenVend. Until then your other
Mercari listings wait.

## Taking listings down

Every sale on Mercari is a paid order. So when an item sells elsewhere, its Mercari listing comes down right away, at night
too, before any import or sales check. The [limits](#limits) still apply: after 20 in 24 hours, the next one
waits. If it already has a buyer, OpenVend leaves it alone and warns you that two buyers
may be waiting.

To do it by hand, set **Take down listings** to **Off** in the settings. You then get an alert with a link.

## Limits

| | Default |
|---|---|
| New listings | 10 a day, between 9 AM and 9 PM |
| Take-downs | 20 in 24 hours, two minutes apart |
| Listings opened for details | 50 a day, ten per visit. New listings and take-downs count too. |
| Quiet hours | 11 PM to 7 AM. Only sales checks and take-downs of what sold elsewhere still run, and imports you ask for. |

OpenVend waits a few seconds between pages, and stops when Mercari shows a security check, a warning or "too many requests".

## Develop

Mercari allows one account per person, so there is no spare one to test with. The tests and [dev mode](dev-mode.md) use a
stand-in: `worker/src/marketplaces/mercari/stand-in.ts`.
