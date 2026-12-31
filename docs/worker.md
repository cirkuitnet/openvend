# The browser worker

Facebook and Mercari have no API for sellers. OpenVend uses them the way you do: in a real browser that is signed in
as you. That browser runs in the `worker` container.

This page covers the worker and Facebook. [Mercari](mercari.md) has its own.

Facebook's terms don't allow automation, and it may restrict accounts that use it. The [limits](#limits) keep the load small
and OpenVend stops when Facebook objects. The risk is yours to weigh.

## Connect Facebook

1. `docker compose up -d` starts the worker with everything else. It registers itself.
2. In OpenVend, choose **Marketplaces → Facebook Marketplace → Connect**, then **Continue**.
3. The worker's browser appears in the page. Sign in, enter your code, and trust the device if Facebook asks. The window
   closes by itself, and the first import starts.

- **Passkeys** don't work there. Choose **Try another way** and use a code.
- **To paste**, press Ctrl+V (Cmd+V on a Mac) or right-click. On a phone, use **Paste** or a long press.
- **In a phone's browser**, tap **Type** to open the keyboard. In the apps it opens when you tap a field.
- **To fetch a code** you can switch apps. The sign-in stays open for five minutes.

If Facebook signs you out, the account shows **Sign in again**. After a security check it pauses and shows **Open
Facebook**.

## What it does

| | |
|---|---|
| Import listings, detect sales, see which are pending | Yes. Only reads. |
| Copy descriptions, photos and details | Yes, slowly. Only reads. |
| Mark listings sold | When the item sells elsewhere or you mark it sold. On by default. |
| Create listings | For the items you pick. |
| Renew old listings | When you ask, or by itself if you switch that on. |
| Delete or edit listings, mark them pending | No. |

Creating listings and marking them sold have worked on real listings, but only on a few so far. Try a throwaway item
first.

## Importing

- **Only what is for sale comes in.** Listings that were sold, expired or gone before OpenVend saw them are left out.
- **The first import** reads the whole list in one visit of up to 90 minutes, and saves as it goes. If that isn't enough, it
  goes on a day later. To read in daily parts, change **First import** in the settings while it runs.
- **Not sure that was everything?** The worker tries twice more, half an hour apart. If it still can't tell, the account asks
  you. Until then nothing new goes up there.
- **If the page crashes or freezes**, it tries again after five minutes. After three tries you get an alert.
- **Deleted a listing on Facebook?** OpenVend may not notice. Archive the item yourself.

**Sales** are noticed within the hour, but not during the quiet hours. If an item was listed so long ago that 300 later ones have sold, the daily import
finds it instead. That import also updates which listings are pending.

## Copying the details

The list shows only titles, prices and covers. So after the first import OpenVend opens each unsold listing once and
copies its description, photos, condition, category, brand and size.

- It fills in only what the item lacks.
- 3,000 listings take about 11 days. The account shows how far it is. Items you also want to sell elsewhere go first.
- A listing under review waits for your decision.
- A page that can't be read is tried three times, a day apart, then skipped.
- Later changes on Facebook aren't copied.
- To change the pace or switch it off: **Copy descriptions and photos** in the account's settings.

## Creating listings

Nothing goes up until you switch Facebook on for an item. To have new items go up by themselves, set **List items on
Facebook** to **Automatically** in the account's settings.

- It uses the item's title, description, up to 10 photos, category and condition. Check the last two under **Facebook
  details** on the item. Without a condition it waits under **To fix**.
- Prices are rounded to whole dollars, because Facebook has no cents.
- Location, delivery and groups stay as Facebook fills them in.
- **List now** skips the wait and the daily maximum, but not the hours.
- Every field is read back. If the form looks different than expected, nothing is published and the item goes to **To
  fix**.

**Never twice.** OpenVend doesn't list an item with the same title as one of your newest listings. If something goes wrong after it clicked
**Publish**, it doesn't try again: **To fix** asks you to check on Facebook, and nothing else goes up on that account until
you answer. The account also waits for you after three other failures.

## Marking items sold

When an item sells elsewhere, or you mark it sold in OpenVend, the worker opens the listing, clicks **Mark as sold** and checks that
it worked. At night this waits until the quiet hours end. **Mark as available** on Facebook undoes it.

- A listing that is already sold or gone counts as done.
- You get an alert when it can't tell or can't confirm. **Try again** is on the alert.
- Archiving an item or choosing **Take down** on its page raises an alert instead: the listing would wrongly say "sold".
  With several items selected, their Facebook listings just stay up.
- If the sale falls through, OpenVend tells you where to put the item back up.
- To do it by hand, set **Mark sold when sold elsewhere** to **Off** in the account's settings.

## Renewing listings

Facebook lets you renew a listing after 7 days, which moves it back up and keeps its views and saves.

- **For the ones you pick:** select items and choose **Renew**, or use a listing's menu on the item's page. **Renew
  listings** on Home shows which are ready.
- **By itself:** choose how many a day under **Renew old listings** in the account's settings.

Facebook offers only 20 at a time, the most recently listed of those that are ready. OpenVend shows the same ones. It never
uses **Relist**, which deletes the listing and posts it again.

## Limits

| | Default |
|---|---|
| Import | Once a day, everything that is for sale |
| Sales check | Every hour, the 300 newest of your sold listings |
| Copying details | 300 listings a day (100 on the first day, 200 on the second), 10 per visit, 15 to 45 seconds apart. New and marked-sold listings count too. |
| New listings | 10 a day, spread between 9 AM and 9 PM |
| Marking sold | 20 in 24 hours, 10 minutes apart |
| Renewing | 50 in 24 hours, 10 per visit |
| Photo downloads | One every 15 seconds |
| Quiet hours | 11 PM to 7 AM, in the time zone `TZ` from `.env`. New listings and marking sold wait too. Imports, sales checks and renewals you ask for still run. |

Most can be changed in the account's settings.

When Facebook shows a warning or a security check, says there were too many requests, or signs you out, the account pauses
and you get an alert. Nothing runs until someone resumes it. Pausing by hand ends a visit within a minute.

## Security

- You type your password into the marketplace's own page. It passes through your server to the worker. Neither stores or
  logs it, and OpenVend never fills in a login form.
- Over plain `http://`, others on the same network could read it. Use [HTTPS](remote-access.md) unless you trust
  everyone on it.
- The signed-in session lives in the `worker-profiles` volume. Treat it like a password, and leave it out of backups you
  share. Disconnecting an account deletes its profile.
- Every OpenVend user can start a sign-in. Nobody can open the browser of an account that is connected.
- The worker opens no ports.

## Resources

Chrome runs only while there is something to do. Leave about 1 GB of memory free, or 2.5 GB with a thousand
listings or more. The image is about 3 GB and x86-64 only, like Google Chrome for Linux.

`WORKER_REPLICAS=0` in `.env` turns the worker off. eBay doesn't need it.

## On another computer

Use this when the server isn't at home. Marketplaces trust a home connection more.

1. In OpenVend, choose **Workers → Add worker → Browser worker** and copy the token.
2. On the other computer, from a copy of this repository:

   ```sh
   docker run -d --name openvend-worker --init --restart unless-stopped \
     --shm-size 512m --security-opt seccomp=worker/seccomp_profile.json \
     -e OPENVEND_URL=https://openvend.example.com -e WORKER_TOKEN=ovw_... \
     -e TZ=America/New_York -v openvend-worker-profiles:/profiles \
     ghcr.io/cirkuitnet/openvend-worker
   ```

3. Set `WORKER_REPLICAS=0` in the server's `.env` and run `docker compose up -d`, so sign-ins go to this worker. Already
   connected accounts? Remove the built-in worker under **Workers** too, then sign in to them again.

Behind a Cloudflare Tunnel, the worker's API must not be blocked: see the routes in [remote-access.md](remote-access.md#set-up-the-tunnel).

An account stays with the worker it was signed in on. Removing a worker signs its accounts out. To bring back a built-in
worker you removed:
`docker compose exec server rm /data/worker/token && docker compose restart server worker`.

## Develop

```sh
npm run build -w @openvend/contract
npm test -w @openvend/worker      # needs Xvfb and `npx playwright install chromium`
OPENVEND_URL=http://localhost:8080 WORKER_TOKEN=ovw_... PROFILE_DIR=./profiles npx tsx worker/src/main.ts
```

The tests use a stand-in for each marketplace (`worker/src/marketplaces/<id>/stand-in.ts`). To add one, see
[Adding a marketplace](architecture.md#adding-a-marketplace).
