# HTTPS and access from outside

A Cloudflare Tunnel gives your server an `https://` address that works anywhere, phone app
included. It connects outward, so you open no ports on your router. You need a domain on
Cloudflare; the free plan is enough. Any other reverse proxy works too, see
[below](#another-reverse-proxy).

## Before you start

- **Use strong passwords.** Anyone on the internet can reach the login page. Check the list under
  **Users** and remove accounts nobody needs.
- **Create the admin first.** A new server should not be public before someone owns it.
- **Cloudflare sees the traffic.** HTTPS ends at Cloudflare and starts again inside the tunnel.
  That includes your OpenVend password and what you type when you
  [sign in to a marketplace](worker.md). To keep that out of it, use the home address for those.

## Set up the tunnel

1. In the Cloudflare dashboard, create a tunnel of type **Cloudflared** and copy its token (the
   long string after `--token` in the install command). Don't run the command.
2. Add these to `.env`:

   ```sh
   PUBLIC_URL=https://openvend.example.com
   COMPOSE_PROFILES=tunnel
   CLOUDFLARE_TUNNEL_TOKEN=...
   ```

3. Give the tunnel these routes, in this order. Cloudflare creates the DNS record with them.

   | Hostname | Path | Service |
   |---|---|---|
   | `openvend.example.com` | `^/api/(docs\|worker)(/\|$)` | `http_status:404` |
   | `openvend.example.com` | | `http://server:8080` |

   The first keeps the API docs and the worker's API at home, where the built-in worker uses them.
   Leave `worker` out of it if you have a [worker on another computer](worker.md#on-another-computer).
4. `docker compose up -d`

In the phone app, enter the same address. Your home address (`http://192.168.1.20:2290`) keeps
working, and is the way in when your internet is down. Browsers keep the two logins apart.

Use a name directly under your domain (`shop.example.com`, not `shop.home.example.com`): the free
certificate covers one level.

## What protects it

- Ten wrong passwords from one address, or 50 for one account from anywhere, block further tries
  for 15 minutes. Tries from home don't count toward the second limit, so a stranger can't lock
  you out there. Devices that are already logged in are not affected.
- With [Google or another provider](openid.md) set up, you can turn passwords off for everyone who
  isn't at home.
- Session cookies are `HttpOnly`, and `Secure` over HTTPS. Requests from other websites are refused.
- Changing a password signs out your other devices.

Don't put Cloudflare Access or another login page in front if you use the phone app. The app
can't get past it.

## Another reverse proxy

It must pass WebSockets, and send `X-Forwarded-For` and `X-Forwarded-Proto`. Set `PUBLIC_URL`.
OpenVend believes those headers from private addresses only. If your proxy has a public one, add it
to `TRUSTED_PROXIES`.
