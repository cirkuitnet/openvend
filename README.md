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
| Facebook Marketplace (browser worker) | Feasibility spike running (`spike/facebook`) |
| Web app (Flutter): first-run setup, inventory, import review, alerts, marketplaces, workers, users | Working |
| iPhone and Android app (same code) | Not started |
| Poshmark, Vinted, ... | Not started |

## Repository

```
app/                 Flutter app; the server serves its web build at /
server/              REST API, inventory, job queue, API-based adapters (eBay)
packages/contract/   job contract + adapter interface shared with workers and the extension
docs/                architecture.md, ebay.md
compose.yaml         app, server and Postgres
```

Run it: [server/README.md](server/README.md). How it fits together: [docs/architecture.md](docs/architecture.md).

## License

[AGPL-3.0](LICENSE). If you run a modified OpenVend for others, share your changes.
