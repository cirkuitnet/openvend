# The website

`site/` is <https://openvend.app>: plain HTML, CSS and a little JavaScript, with no build step. It is
hosted on Cloudflare Pages. `_headers` holds the security headers Pages sends, so scripts, styles and
images must come from the site itself.

Preview it with any static file server:

```sh
python3 -m http.server 8000 -d site
```

Publish it, with a Cloudflare API token that has **Cloudflare Pages: Edit**:

```sh
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler pages deploy site --project-name openvend --branch main
```

The page says what works and what is coming. When a feature lands, remove its "Coming soon" label and, for sales
and delisting, update `outcomes` in `site/site.js`.

Screenshots are the real app with made-up items; keep real accounts, names and server addresses out of
them. The product photos are from Pexels, whose license allows this use without credit. Photo ids:
4637874, 5943406, 6580016, 6777913, 6962809, 8502477, 8767273, 10919291, 11096066, 14641424, 26851196,
31448999.
