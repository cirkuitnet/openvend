# Dev mode

A second OpenVend for testing. It can't touch your real listings.

| | Real server | Dev instance |
|---|---|---|
| eBay | The real one | eBay's test site. It doesn't start with production keys. |
| Facebook, Mercari | The real ones | Stand-ins that run inside the worker |
| Every screen | | A purple **DEV** bar |
| **Test data** page | | Adds sample items, wipes everything |

## Set it up

In a folder of its own, next to the real server's:

```sh
git clone https://github.com/cirkuitnet/openvend openvend-dev && cd openvend-dev
cp .env.dev.example .env      # fill in DB_PASSWORD, SECRET_KEY and the eBay test keys
docker compose up -d
docker compose logs server    # the setup code
```

Open it on port 2291. It has its own containers, database, photos and logins.

It needs about 1.5 GB of memory, mostly for the worker's browser. Without Facebook and Mercari, set
`WORKER_REPLICAS=0`.

## eBay's test site

It needs its own keyset and RuName, made in the developer portal like the [real ones](ebay.md), and two test users: a seller
and a buyer. Connect OpenVend as the seller, who needs business policies too. Buy something as the buyer to try sale
detection. Category suggestions there are placeholders, so type a category number instead.

## The stand-ins

Facebook and Mercari have no test site, so the worker brings its own. Connect them under **Marketplaces** as usual. Never type a real password there. They have only the pages OpenVend uses, and
the worker goes through them faster, so what works here can still fail on the real site.

| | Facebook | Mercari |
|---|---|---|
| Open it yourself | Port 2292 | Port 2293 |
| Sign in | Any email address, password and code | Any email address and password, code 123456 |
| Make something sell | **Mark as sold** | **Buy this one** on the home page |
| Bring the first listings back | **Start over** on the home page | The same |
| Move it, in `.env` | `STAND_IN_PORT`, `STAND_IN_URL` | `MERCARI_STAND_IN_PORT`, `MERCARI_STAND_IN_URL` |

The next sales check finds what sold.

## Keeping them apart

- A dev server refuses a real server's database, and the other way round. The same goes for workers.
- They use different cookies, so one browser can be logged in to both.
- AI features are not separate: with a key entered, a dev server uses the real provider.
