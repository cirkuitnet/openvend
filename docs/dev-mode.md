# Dev mode

A second OpenVend for testing. It can't touch your real listings, and its data can be wiped.

| | Real server | Dev instance |
|---|---|---|
| eBay | Production or sandbox | Sandbox only. With production keys it doesn't start. |
| Facebook, Mercari | The real ones | Stand-ins that run inside the worker |
| Every screen | | A purple **DEV** bar |
| **Test data** page | | Adds sample items, wipes everything |

It is a whole instance and not a setting per user, because items, accounts and marketplace keys belong
to the server.

## Set it up

In a folder of its own, next to the real server's:

```sh
git clone https://github.com/cirkuitnet/openvend openvend-dev && cd openvend-dev
cp .env.dev.example .env      # fill in DB_PASSWORD, SECRET_KEY and the eBay sandbox keys
docker compose up -d
docker compose logs server    # the setup code
```

`COMPOSE_FILE` in that `.env` adds `compose.dev.yaml`, which switches dev mode on and names the project
`openvend-dev`. So the containers, database, photos and logins are its own. Open it on port 2291.

Leave about 1.5 GB of memory free for it. Most of that is for the worker's browser, which only runs while
there is something to do on Facebook or Mercari. Don't need them? Set `WORKER_REPLICAS=0`.

## Facebook

Connect it under **Marketplaces** as usual. The page that opens is the stand-in: any email address,
password and code will do. Don't type a real password. It starts with a few listings. One has the
photo of a sample item and one only a similar title, so an import asks about both.

Open the stand-in yourself on port 2292. **Mark as sold** there is how something "sells on Facebook":
the next sales check finds it. **Start over** on its home page brings the first listings back.

It has only the pages OpenVend uses, and the worker goes through them faster than on the real site. That
something works here doesn't prove that it works on Facebook.

## Mercari

The same, on port 2293: any email address and password, and the code is 123456. **Buy this one** on its
home page is how something sells there. `MERCARI_STAND_IN_PORT` and `MERCARI_STAND_IN_URL` in `.env` move it.

## Keeping them apart

- A database remembers whether it belongs to a dev instance. A dev server refuses a real one, and the
  other way round.
- A dev server only works with a worker in dev mode, and a real one refuses such a worker.
- They use different cookies, so you can be logged in to both in one browser.

AI features aren't part of this: with a key entered, a dev server uses that provider like any other.
