# OpenVend

Self-hosted, open-source crosslisting for resellers.

Keep one inventory and list it on eBay, Facebook Marketplace and Mercari. When something sells on one,
OpenVend takes it down on the others, so you never sell the same item twice.

- **Your server, your data.** Runs in Docker on your own hardware.
- **Phone and web.** One app for Android, iPhone and the browser.
- **Always on.** Your server watches for sales, so your laptop can sleep.
- **Pluggable.** Each marketplace is its own adapter.

> Early development. Expect rough edges and breaking changes.

## Marketplaces

| | eBay | Facebook | Mercari |
|---|---|---|---|
| Connects through | Official API | [Browser worker](docs/worker.md) | [Browser worker](docs/worker.md) |
| Import listings and details | Yes | Yes | Yes |
| Detect sales | Yes | Yes | Yes |
| Take down what sold elsewhere | Yes | Yes, as "sold" | Yes |
| Create listings | Yes | Yes | Yes |
| Renew old listings | Not needed | Yes | No |
| Setup | [ebay.md](docs/ebay.md) | [worker.md](docs/worker.md) | [mercari.md](docs/mercari.md) |

Facebook and Mercari have worked on real accounts. Creating eBay listings and detecting eBay sales are proven in eBay's
sandbox only. Poshmark, Vinted and others aren't started.

Facebook's and Mercari's terms don't allow automation. OpenVend goes slowly and stops when they object, but
the risk to your account is yours.

## Also in it

- Matching of imported listings to items you already have, by SKU, photo and title
- Bulk listing, take-down, tagging and renewing
- [AI features](docs/ai.md), optional: listings from photos, eBay's questions, search in your own words. Works
  with OpenAI, Claude or your own model, but only the last has been tried for real.
- [Notifications on phones](docs/notifications.md)
- [Sign-in with Google or another OpenID provider](docs/openid.md)

## Run it

You need Docker on an x86-64 machine. Follow [server/README.md](server/README.md), then:

- [HTTPS and access from outside](docs/remote-access.md)
- [Phone apps](app/README.md): build them yourself for now, they aren't in the stores
- [A second instance for testing](docs/dev-mode.md)

## Repository

```
app/                 Flutter app for web, Android and iPhone
server/              REST API, inventory, job queue, eBay
worker/              the browser that uses Facebook and Mercari
packages/contract/   jobs and adapter interface that server and worker share
docs/                guides; architecture.md explains how it fits together
site/                openvend.app
```

## More

[Architecture](docs/architecture.md) · [Privacy](PRIVACY.md) · License: [AGPL-3.0](LICENSE). If you run a modified
OpenVend for others, share your changes.
