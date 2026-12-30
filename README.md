# OpenVend

Self-hosted, open-source crosslisting for resellers.

List an item once and track it across eBay, Facebook Marketplace, Poshmark, Vinted and more. When it sells on one platform, OpenVend delists it everywhere else so you never sell the same item twice.

- **Your server, your data.** Runs in Docker on your own hardware.
- **Phone-first.** iOS and Android apps, plus a web UI.
- **Always on.** A headless browser worker handles marketplaces without APIs, so sale detection doesn't depend on your laptop being awake.
- **Pluggable.** Each marketplace is its own adapter, so the community can keep them working.

> Early development. Not ready for use yet.

## Status

| Piece | State |
|---|---|
| Server: inventory, job queue, worker protocol, REST API | Working, tested |
| eBay (official API): import, sale detection, delist | Working against mocks; sandbox testing next. Setup: [docs/ebay.md](docs/ebay.md) |
| Import from marketplaces, with matching to existing items | Working |
| Facebook Marketplace (browser worker) | Sign-in inside the web app, import, sale detection, copying details, take-down (Deactivate) and creating listings built. Marking items sold is built too, and on by default. So is listing items, for the items you pick. Setup: [docs/worker.md](docs/worker.md) |
| Mercari (browser worker) | Sign-in inside the web app, import and sale detection built, tested against a stand-in only. Setup: [docs/mercari.md](docs/mercari.md) |
| Web app (Flutter): first-run setup, inventory, import review, alerts, marketplaces, workers, users | Working |
| Finding dark or blurry photos and likely duplicate items | Working |
| Optional AI features: listings from photos, text for each marketplace, search in your own words, with OpenAI, Claude or your own model | Working with a self-hosted model. OpenAI and Claude tested against a stand-in only. Setup: [docs/ai.md](docs/ai.md) |
| Android app (same code) | First test build, home network only |
| iPhone app (same code) | In testing |
| Poshmark, Vinted, ... | Not started |

## Repository

```
app/                 Flutter app; the server serves its web build at /
server/              REST API, inventory, job queue, API-based adapters (eBay)
worker/              browser worker for marketplaces without an API (Facebook, Mercari)
packages/contract/   job contract + adapter interface shared with workers and the extension
docs/                architecture.md, ebay.md, worker.md, mercari.md, remote-access.md, openid.md, ai.md, notifications.md, dev-mode.md, website.md
site/                the openvend.app website
compose.yaml         app, server, worker and Postgres
```

Run it: [server/README.md](server/README.md). HTTPS and access from outside: [docs/remote-access.md](docs/remote-access.md). Sign in with Google or your own OpenID provider: [docs/openid.md](docs/openid.md). AI features: [docs/ai.md](docs/ai.md). Notifications on phones: [docs/notifications.md](docs/notifications.md). A second instance for testing: [docs/dev-mode.md](docs/dev-mode.md). How it fits together: [docs/architecture.md](docs/architecture.md).

## License

[AGPL-3.0](LICENSE). If you run a modified OpenVend for others, share your changes.
