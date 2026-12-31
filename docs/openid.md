# Sign in with Google or another OpenID provider

People can log in to OpenVend with Google or your own [Authentik](https://goauthentik.io),
[Keycloak](https://www.keycloak.org), [Authelia](https://www.authelia.com) or other OpenID Connect provider, in the browser
and the phone app. One provider at a time.

**Only your users get in.** First add them under **Users**, with their email address at the provider. Signing in never creates
an account.

You register OpenVend with the provider yourself, because it only sends people back to addresses registered there.

## Google

Google requires an `https://` address with a real domain. Set up [HTTPS](remote-access.md) first, with `PUBLIC_URL` in
`.env`.

1. In OpenVend, open **Users**, and under **Signing in** choose **Set up**. Copy the redirect URL, which looks like
   `https://openvend.example.com/api/auth/oidc/callback`.
2. Open the [Google Auth Platform](https://console.cloud.google.com/auth/overview) and create a project if it asks for one.
3. Choose **Get started**. Enter an app name (`OpenVend`) and your email address, choose **External** as the audience, and
   enter your email address again as the contact.
4. Under **Clients**, choose **Create client** and **Web application**, also for the phone app. Add the URL from step 1 to
   **Authorized redirect URIs**. Leave the JavaScript origins empty.
5. Copy the **client ID** and **client secret** right away. Google shows the secret only once.
6. Under **Audience**, choose **Publish app**, so that it isn't limited to test users. This needs no review by Google.
7. Enter both in OpenVend and save. Log out and choose **Sign in with Google**.

`redirect_uri_mismatch` means the URL in step 4 differs from the one in step 1. A change there can take minutes, sometimes
hours. Google deletes clients that nobody uses for six months, after a warning by email.

## Other providers

Create a confidential client for the authorization code flow, with the redirect URL from **Users** and the scopes
`openid email profile`. In OpenVend, choose **Another OpenID provider** and enter its issuer address.

| Provider | Issuer address |
|---|---|
| Authentik | `https://auth.example.com/application/o/<application slug>/` |
| Keycloak | `https://auth.example.com/realms/<realm>` |
| Authelia | `https://auth.example.com` |

The provider has to say that the email address is verified (`email_verified`). Otherwise anyone who can type your
address into their profile there could log in as you.

- **Authentik** says "not verified" for everyone since 2025.10. If you create the accounts there yourself, replace the default
  scope mapping for `email` with one that says `True`:
  [instructions](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/verify-email-address/).
- **Keycloak**: turn on **Email verified** for the user.
- **Authelia** needs the client to accept the secret in the request body:

  ```yaml
  identity_providers:
    oidc:
      clients:
        - client_id: openvend
          client_name: OpenVend
          client_secret: '$pbkdf2-sha512$...'   # authelia crypto hash generate pbkdf2
          redirect_uris: ['https://openvend.example.com/api/auth/oidc/callback']
          scopes: [openid, email, profile]
          token_endpoint_auth_method: client_secret_post
  ```

The OpenVend server has to reach the provider too, not only your browser. Use `http://` only for a provider on your home
network.

## Passwords only at home

Passwords keep working next to the provider, so someone could still guess one. **Passwords only at home**, under **Users**,
leaves only the provider for sign-ins from the internet. At home passwords still work, for when the provider or your internet
is down. You have to sign in with the provider once before you can turn it on.

"Home" means a private address that isn't `PUBLIC_URL`. Behind your own reverse proxy that needs `X-Forwarded-For`, see
[remote-access.md](remote-access.md#another-reverse-proxy).

Locked out of a server that isn't at home? Run `ssh -L 2290:localhost:2290 your-server` and open
<http://localhost:2290>.

## Good to know

- The provider sends people back to `PUBLIC_URL`, or without it to the address you have open. So from a local address, the
  browser continues at the public one. The phone app stays on the address you gave it.
- The first sign-in ties the user to that account at the provider. A new owner of the email address can't log in. If someone
  gets a new account with the same address, choose **Disconnect** in the menu next to the user.
- Removing someone at the provider doesn't sign out their devices here. Remove them under **Users**.
- `docker compose logs server` explains failed sign-ins.
- The client secret is encrypted with `SECRET_KEY` and never shown again.
