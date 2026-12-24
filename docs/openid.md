# Sign in with Google or another OpenID provider

People can log in to OpenVend with an account they already have: Google, or your own
[Authentik](https://goauthentik.io), [Keycloak](https://www.keycloak.org),
[Authelia](https://www.authelia.com) or any other OpenID Connect provider. It works in the browser
and in the phone app, with one provider at a time.

**Only your users get in.** Add someone under **Users** first, with the email address of their
account at the provider. Nobody gets an OpenVend account by signing in.

You register OpenVend with the provider yourself and get a client ID and a secret. OpenVend can't
bring its own: a provider only sends people back to addresses registered for that client, and
yours is not known in advance.

## Google

Google requires an `https://` address with a real domain. It refuses `http://` and IP addresses.
Set up [HTTPS](remote-access.md) first, with `PUBLIC_URL` in `.env`.

1. In OpenVend, open **Users**, and under **Signing in** choose **Set up**. Copy the redirect URL.
   It looks like `https://openvend.example.com/api/auth/oidc/callback`.
2. Open the [Google Auth Platform](https://console.cloud.google.com/auth/overview) and create a
   project if it asks for one, for example `OpenVend`.
3. Choose **Get started**. Enter an app name (`OpenVend`) and your email address, choose
   **External** as the audience, and enter your email address again as the contact.
4. Open **Clients**, then **Create client**:
   - Application type: **Web application**. Also if you only use the phone app.
   - **Authorized redirect URIs**: add the URL from step 1. Leave the JavaScript origins empty.
5. Copy the **client ID** and the **client secret** right away. Google shows the secret only once.
6. Open **Audience** and choose **Publish app**, so that it isn't limited to test users. OpenVend
   asks for nothing but the name and email address, which needs no review by Google.
7. Back in OpenVend, enter both and save. Log out and choose **Sign in with Google**.

If Google says `redirect_uri_mismatch`, the URL in step 4 differs from the one in step 1. A change
there can take a few minutes, sometimes hours. Google deletes clients that nobody uses for six
months, and sends an email before it does.

## Other providers

Create a confidential client (a web application with a secret) for the authorization code flow,
with the redirect URL from **Users** and the scopes `openid email profile`. In OpenVend, choose
**Another OpenID provider** and enter its issuer address. The address of its
`openid-configuration` works too.

| Provider | Issuer address |
|---|---|
| Authentik | `https://auth.example.com/application/o/<application slug>/` |
| Keycloak | `https://auth.example.com/realms/<realm>` |
| Authelia | `https://auth.example.com` |

The provider has to say that the email address is verified (`email_verified`). Otherwise anyone who
can type your address into their profile there could log in as you.

- **Authentik** has said "not verified" for everyone since 2025.10. If you create the accounts
  there yourself, add a scope mapping for `email` that says `True`, and use it in the provider
  instead of the default one: [instructions](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/verify-email-address/).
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

The OpenVend server has to reach the provider too, not only your browser. Use `http://` only for a
provider on your home network.

## At home

The provider sends people back to one address: `PUBLIC_URL`, or without it the one you have open.
If you open OpenVend by its local address, **Sign in with ...** continues at the public one. The
phone app stays on the server address you gave it.

Passwords keep working next to the provider. So the login page isn't any safer yet: someone could
still guess one. To change that, turn on **Passwords only at home** under **Users**. From the
internet, only the provider works then. On your home network passwords still do, so you can get in
when the provider or your internet is down. You need to have signed in with the provider once
yourself before you can turn it on.

"Home" means a private address that isn't `PUBLIC_URL`. With another reverse proxy than the
tunnel, make sure it sends `X-Forwarded-For`, see [remote-access.md](remote-access.md#another-reverse-proxy).
Locked out of a server that isn't at home? Open it through SSH:
`ssh -L 2290:localhost:2290 your-server`, then <http://localhost:2290>.

## Good to know

- The first sign-in ties the user to that account at the provider. After that the email address no
  longer matters: a new owner of the address can't log in. If someone gets a new account with the
  same address, choose **Disconnect** in the menu next to the user. Changing the user's email
  address in OpenVend does the same.
- Removing someone at the provider doesn't sign out their devices here. Remove them under **Users**.
- Failed sign-ins are explained in the server's log: `docker compose logs server`.
- The client secret is encrypted with `SECRET_KEY`, and never shown again.
