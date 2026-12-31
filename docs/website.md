# The website

`site/` is <https://openvend.app>: plain HTML, CSS and a little JavaScript on Cloudflare Pages, without a build step.
`_headers` sets the security headers. They allow scripts, styles and images from the site itself only.

```sh
python3 -m http.server 8000 -d site     # preview

# after changing style.css or site.js: browsers keep both for 4 hours, so give them a new address
for f in style.css site.js; do
  sed -i -E "s#$f(\?v=[0-9a-f]+)?\"#$f?v=$(sha256sum site/$f | cut -c1-8)\"#" site/index.html site/404.html
done

# publish, with a token that has Cloudflare Pages: Edit
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler pages deploy site --project-name openvend --branch main
```

When a feature lands, remove its "Coming soon" label. For sales and take-downs, also update `outcomes` in
`site/site.js`.

Screenshots show the real app with made-up items. Keep real accounts, names and server addresses out of them. The product
photos are from Pexels, whose license allows this without credit: 4637874, 5943406, 6580016, 6777913, 6962809,
8502477, 8767273, 10919291, 11096066, 14641424, 26851196, 31448999.
