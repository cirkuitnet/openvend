# The browser worker

Some marketplaces (Facebook, Mercari) have no API for sellers. OpenVend uses them the way you do: in a
real browser that is signed in as you. That browser runs in the `worker` container.

This page is about Facebook. Mercari has [its own](mercari.md).

## Connect Facebook

1. `docker compose up -d` starts the worker with everything else. It registers itself; there is
   no token to copy.
2. In the web app: **Marketplaces → Facebook Marketplace → Connect**, then **Continue**.
3. The worker's browser appears in the page. Sign in, enter your code, and choose to trust the
   device if Facebook asks. The window closes by itself once you're in, and the first import starts.

If Facebook signs you out later, the account shows **Sign in again**. If it wants a security
check, the account pauses and shows **Open Facebook**. Both open the same window.

Passkeys don't work in that browser: they stay on your own devices. If Facebook asks for one, choose
**Try another way** and use a code. The window says so when Facebook asks.

To paste, press Ctrl+V (Cmd+V on a Mac) or right-click the page. On a phone, use the **Paste** button or press
long on the page. In the phone apps the keyboard opens when you tap a field, and can offer saved passwords and
texted codes. In a phone's browser, tap **Type** first.

On a phone you can switch to another app for a login code. The sign-in stays open for five minutes.

## What it does

| | |
|---|---|
| Import listings, detect sales, see which are pending | Yes. Opens "Your listings", scrolls, reads. Clicks nothing. |
| Copy descriptions, photos and condition | Yes, slowly. Opens each listing once (below). Clicks nothing. |
| Mark a listing sold when its item sells elsewhere, or you mark it sold in OpenVend | Yes, unless you switch it off (below). Then an alert asks you to do it. |
| List items | Off until you switch it on (below). |
| Renew old listings | When you ask, or by itself once you switch it on (below). |
| Delete listings, mark them pending | No. |

Marketplaces may restrict accounts that use automation, and Facebook's terms don't allow it. The
limits below keep the load small and stop when Facebook objects. They don't make it allowed. That
risk is yours to weigh.

## Copying the details

"Your listings" shows only titles, prices and covers. Once the first import has read
that list, OpenVend opens each unsold listing once and copies its description, all its photos, its
condition, and its category, brand and size where Facebook has them. An item in "Miscellaneous" gets no
category.

- It fills in what is empty on the item. What someone wrote stays. Photos are added only while
  the item has none, or just the cover from the import.
- It opens 10 listings per visit, spread over the day, up to 300 a day. It starts
  with 100 on the first day and 200 on the second. 3,000 listings take about 11 days.
  The account shows how far it is and when it should be done. Listings of items you also want to sell somewhere else go first, then the newest,
  in the order of Facebook's own list.
- Change the pace or switch it off under **Marketplaces → Settings → Copy descriptions and photos**.
  That choice appears once the account's worker is new enough.
- A listing under review waits until you have decided what it belongs to.
- A page that can't be read is tried three times, a day apart. If none can, an alert tells you.
- What you change on Facebook after that isn't copied again.

This has only been tested against a stand-in for Facebook.

## Listing items

OpenVend can fill in Facebook's form for a new listing and publish it. A newly connected account lists
**Only items I pick**: switch Facebook on for an item and it goes up. Change that per account under
**Marketplaces → Settings → List items on Facebook**. The setting appears once the account's worker is
new enough. It has put up one real listing so far, and everything else was tested against a stand-in
for Facebook. Try it with a throwaway item first. Posting may draw more attention to an account than reading does.

- It uses the title, description and price for Facebook where an item has its own, up to 10 photos
  (without the location phones add to them), and a category and condition. Those two come from the
  item. Check or change them on the item under **Facebook details**. Without a condition
  it can use, the item waits under **To fix**.
- Facebook has no cents, so prices are rounded to whole dollars, and never below one.
- Location, delivery and groups stay as Facebook fills them in.
- One at a time, 10 a day between 9 AM and 9 PM unless you change that, never in the quiet hours.
- **List now** on an item skips the wait between two posts and doesn't count toward the daily maximum. The
  hours and every check below still apply. The item says when it goes up.
- Every field is read back. If the form looks different than expected, the worker leaves without
  publishing, and the item goes to **To fix** with the reason.

**Never twice.** Before it starts, the worker looks at your newest listings, and leaves an item alone
when an unsold one has the same title. Right before it clicks **Publish** it asks the server, which says
yes once. After that it looks for the new listing in your list. If it can't find it, or anything else
goes wrong from there on, nothing tries again by itself: the item is under **To fix**, with a button to
check on Facebook, and nothing else goes up on that account until you say whether it is there. If it is,
an import finds it. If it isn't, it goes back in line. The account also waits for you after three
failures of any other kind.

## Marking items sold

When an item sells on another marketplace, OpenVend can click **Mark as sold** on Facebook for you.
That hides the listing from buyers. You can undo it on Facebook with **Mark as available**.

This is on by default. Switch it off per account: **Marketplaces → Settings → When an item sells
elsewhere**. It works, and the switch appears, once the account's worker is new enough. It has
worked on real listings from the list, but from a listing's own page it has only been tested against a
stand-in for Facebook. Clicking may draw more attention to an account than reading does.

- The same goes for an item you mark sold in OpenVend, also when you pick Facebook as the place it
  sold. If you marked it there yourself already, nothing is counted twice.
- The worker opens the listing's own page, clicks, and opens the page again to check.
- If that page has no such button, it looks for the listing among the first 300 of your list. There it
  leaves the click to you, with an alert, when two unsold listings have the same title.
- If Facebook says the listing is sold already, or not available any more, that counts as done, without an
  alert. Did a buyer on Facebook get it too? OpenVend can't tell that from a listing you marked sold yourself.
- You do get an alert when it can't tell whether the listing is down, or can't confirm that it worked.
  **Try again** is on the alert.
- Archiving an item, or choosing **Take down** for one that didn't sell, still raises an alert: the
  listing would wrongly say "sold".
- If you mark it sold on Facebook yourself after an alert, OpenVend doesn't count that as another sale.
- If the sale falls through, OpenVend tells you where to put the item back up. It doesn't do that itself.

## Renewing listings

Facebook lets you renew a listing after a while, which moves it back up. It keeps its views and saves.
OpenVend can click **Renew** for you: select items and choose **Renew**, or use the menu of a listing on
the item's page. **Renew listings** on Home shows the ones that are ready. So does the filter **Only ready
to renew** under Items.

To have it done by itself, choose how many a day under **Marketplaces → Settings → Renew old listings**.
It is off by default.

- Facebook says when each listing can be renewed. On the account we looked at, that was after 7 days.
- Facebook offers only 20 at a time: the most recently listed of those that are ready. As they are renewed, the
  next ones move up. OpenVend shows the same ones as ready. A listing counts as renewed only when Facebook says so.
- It never uses **Relist**, which deletes a listing and posts it again.

## Going easy on Facebook

| | Default |
|---|---|
| First import | The whole list in one visit, saved as it goes |
| Sales check | Every hour, the 300 newest of your sold listings, with Facebook's own filter for them |
| Import after that | Once a day, everything that is for sale. What is missing there is looked up among up to 1,000 sold listings, which finds older sales. |
| Copying details | Up to 300 listings a day (100 on the first day, 200 on the second), 10 per visit, 15 to 45 seconds between them. Listings put up or marked sold that day count too. |
| New listings | At most 10 a day, evenly between 9 AM and 9 PM |
| Marking sold | At most 20 in 24 hours, 10 minutes apart |
| Renewing | At most 50 in 24 hours, up to 10 per visit. |
| Photos | One every 15 seconds, one at a time. First photos that the list showed during an import needn't be downloaded. |
| Quiet hours | 11 PM to 7 AM (time zone: `TZ` in `.env`). What you ask for yourself still runs. |

Change the pace per account under **Settings**.

**An import** reads only what is for sale, with Facebook's own filters: the page gets heavier with every
listing, and with all the sold ones it can become too much for the browser. The first import shows under the account
how far it is. Facebook's seller dashboard says how many listings are up, but stops counting
at 20, so with more than that there is no percentage. The page can only be read
from the top, so reading it in daily parts means scrolling past the same listings again and again.
You can still choose that under **Settings → First import** while it is under way. A visit ends after
90 minutes at the latest. If that wasn't enough, the next one is a day later, and asking for another
before that is refused. If Facebook says there are more listings but stops loading them, the import
fails and says so, and what was read is kept.

**Is that all of them?** An import counts as finished when Facebook says that the list ends there, or
when it found exactly as many listings as the dashboard says. If the list stops far short of that, the worker tries
again, twice, half an hour apart. If nobody can tell, the account asks you. Until that's settled, nothing
new goes up on it: it might be there already. One empty page doesn't end your listings either. It takes a
dashboard that says zero, or a second import that finds nothing.

**When the page crashes or freezes**, the worker closes the browser and tries again five minutes later. A page
gets two minutes to answer. After three tries an alert tells you, and **Import listings** starts it again.

**Only what is for sale comes in.** Listings that are sold, expired or taken down when OpenVend first
sees them are left out, and so is one that doesn't say whether it is sold. Deleted listings aren't in
the list at all. Delete one after it came in, and OpenVend doesn't notice: archive the item yourself.

**A sale** is noticed within the hour, unless the item was listed so long ago that 300 later ones have
sold: Facebook sorts that list by when things were listed. The daily import finds those, so up to a day
later. It also updates which listings are pending. If you make imports rarer, both take longer. When
nothing has sold yet, or the filter doesn't work, the check reads the first 300 of all listings instead.

**It stops** when Facebook shows a warning or a security check, says there were too many requests, or
signs the account out. The account pauses, photo downloads included, and an alert asks you to look.
Nothing runs until someone resumes it. Pausing an account by hand ends a visit within a minute.

A visit makes way when someone needs the browser to sign in, and continues ten minutes later.

## Security

- You type your password into the marketplace's own page. It passes through your OpenVend server
  to the worker, and neither stores or logs it. OpenVend never fills in a login form.
- Over plain `http://`, what you type can be read by others on the same network, as with
  OpenVend's own login. Use [HTTPS](remote-access.md) unless you trust everyone on it.
- The signed-in session lives in the `worker-profiles` volume. Treat the volume like a password,
  and leave it out of backups you share. Disconnecting an account deletes its profile.
- Everyone with a login on your OpenVend can start a sign-in. Nobody can open the browser of an
  account that is already connected.
- The worker opens no ports. It connects to the server.

## Resources

Chrome runs only while there is something to do, one browser at a time. Leave about 1 GB of
memory free for it, or 2.5 GB with a thousand listings or more: the page keeps all of them. The image is about 2 GB and x86-64 only, because Google Chrome for Linux is.

`TZ` in `.env` sets the browser's time zone. `WORKER_REPLICAS=0` turns the worker off.

## On another computer

Use this when the server isn't at home: marketplaces trust a home connection more.

1. In the web app: **Workers → Add worker → Browser worker**. Copy the token.
2. On the other computer, from a copy of this repository:

   ```sh
   docker run -d --name openvend-worker --init --restart unless-stopped \
     --shm-size 512m --security-opt seccomp=worker/seccomp_profile.json \
     -e OPENVEND_URL=https://openvend.example.com -e WORKER_TOKEN=ovw_... \
     -e TZ=America/New_York -v openvend-worker-profiles:/profiles \
     ghcr.io/cirkuitnet/openvend-worker
   ```

3. Set `WORKER_REPLICAS=0` on the server, so sign-ins go to this worker.

An account stays with the worker it was signed in on. Removing a worker signs its accounts out.
The built-in worker stays removed until you delete its token and restart:
`docker compose exec server rm /data/worker/token && docker compose restart server worker`.

## Develop

```sh
npm run build -w @openvend/contract
npm test -w @openvend/worker      # needs Xvfb and `npx playwright install chromium`
OPENVEND_URL=http://localhost:8080 WORKER_TOKEN=ovw_... PROFILE_DIR=./profiles npx tsx worker/src/main.ts
```

The tests sign in to a stand-in for each marketplace (`worker/src/marketplaces/<id>/stand-in.ts`). A new marketplace
implements `BrowserAdapter` (`worker/src/marketplaces/adapter.ts`), gets a line in
`worker/src/marketplaces/index.ts` and a descriptor in `server/src/marketplaces/<id>/descriptor.ts`. See
"Adding a marketplace" in [architecture.md](architecture.md).
