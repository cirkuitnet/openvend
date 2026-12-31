# HTTPS and access from outside

A Cloudflare Tunnel gives your server an `https://` address that works anywhere, without opening ports on your router. You
need a domain on Cloudflare; the free plan is enough. [Any other reverse proxy](#another-reverse-proxy) works too.

## Before you start

- **Create the admin first**, so nobody else can claim the server.
- **Use strong passwords**, and remove users nobody needs. Anyone on the internet can reach the login page.
- **Cloudflare can see the traffic**, including your OpenVend password and what you type when you
  [sign in to a marketplace](worker.md). Use the home address for those if you mind.

## Set up the tunnel

1. In the Cloudflare dashboard, create a tunnel of type **Cloudflared** and copy its token: the long string after
   `--token` in the install command. Don't run the command.
2. Add to `.env`:

   ```sh
   PUBLIC_URL=https://openvend.example.com
   COMPOSE_PROFILES=tunnel
   CLOUDFLARE_TUNNEL_TOKEN=...
   ```

3. Give the tunnel these routes, in this order. Cloudflare creates the DNS record.

   | Hostname | Path | Service |
   |---|---|---|
   | `openvend.example.com` | `^/api/(docs\|worker)(/\|$)` | `http_status:404` |
   | `openvend.example.com` | | `http://server:8080` |

   The first keeps the API docs and the worker's API at home. With a
   [worker on another computer](worker.md#on-another-computer), leave `worker` out of it.
4. `docker compose up -d`

Use a name directly under your domain (`shop.example.com`, not `shop.home.example.com`): the free certificate covers one
level.

Enter the same address in the phone app. The home address (`http://192.168.1.20:2290`) keeps working, also when your
internet is down.

Don't put Cloudflare Access or another login page in front if you use the phone app. The app can't get past it.

## What protects it

- Ten wrong passwords from one address, or 50 for one account, block further tries for 15 minutes. Tries from home don't
  count toward the 50, so a stranger can't lock you out there.
- With [Google or another provider](openid.md), you can turn passwords off outside your home.
- Session cookies are `HttpOnly`, and `Secure` over HTTPS. Requests from other websites are refused.
- Changing a password signs out your other devices.

## Another reverse proxy

It must pass WebSockets and send `X-Forwarded-For` and `X-Forwarded-Proto`. Set `PUBLIC_URL`. OpenVend believes those headers
from private addresses only. If your proxy has a public one, add it to `TRUSTED_PROXIES`.
