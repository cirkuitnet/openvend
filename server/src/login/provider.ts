import type { FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { LoginProvider } from '../db/schema.js';
import { isPrivate } from '../http/login-limiter.js';
import type { Sealer } from '../lib/crypto.js';

export const GOOGLE_ISSUER = 'https://accounts.google.com';
const SCOPE = 'openid email profile';
const TIMEOUT_SECONDS = 15;
/** How long to trust a provider's published endpoints before asking again. */
const DISCOVERY_TTL_MS = 60 * 60_000;

/** What has to survive the trip to the provider and back, in the browser's own cookie. */
export interface LoginChecks {
  state: string;
  nonce: string;
  verifier: string;
}

export interface Identity {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
}

/** The origin people reach this server at. The provider sends them back there. */
export function baseUrl(config: Pick<Config, 'PUBLIC_URL'>, req: FastifyRequest): string {
  return config.PUBLIC_URL ? new URL(config.PUBLIC_URL).origin : `${req.protocol}://${req.host}`;
}

/** An admin can limit passwords to the home network, where they remain the way in if the provider fails. */
export function passwordsAllowed(config: Pick<Config, 'PUBLIC_URL'>, provider: LoginProvider | null, req: FastifyRequest): boolean {
  if (!provider?.passwords_home_only) return true;
  const publicHost = config.PUBLIC_URL ? new URL(config.PUBLIC_URL).host : null;
  // The second check is for a proxy that doesn't say who the client is.
  return isPrivate(req.ip) && req.host !== publicHost;
}

/** The OpenID Connect provider an admin set up, if any. */
export class LoginProviders {
  private discovered: { key: string; until: number; config: Promise<oidc.Configuration> } | null = null;

  constructor(
    private readonly db: Database,
    private readonly sealer: Sealer,
    private readonly fetchImpl: typeof fetch,
  ) {}

  async get(): Promise<LoginProvider | null> {
    return (await this.db.selectFrom('login_provider').selectAll().executeTakeFirst()) ?? null;
  }

  /** Check that a provider answers at this address. Returns the issuer exactly as it spells it. */
  async findIssuer(address: string): Promise<string> {
    return (await this.discover(address, 'none', undefined)).serverMetadata().issuer;
  }

  async authorizeUrl(provider: LoginProvider, redirectUri: string): Promise<{ url: string; checks: LoginChecks }> {
    const config = await this.configuration(provider);
    const checks = { state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier() };
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri,
      scope: SCOPE,
      state: checks.state,
      nonce: checks.nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(checks.verifier),
      code_challenge_method: 'S256',
      // Households share devices: let people pick, instead of taking whoever used Google last.
      ...(provider.issuer === GOOGLE_ISSUER ? { prompt: 'select_account' } : {}),
    });
    return { url: url.href, checks };
  }

  /** Exchange the code in the address the provider sent the browser to. */
  async identify(provider: LoginProvider, callbackUrl: URL, checks: LoginChecks): Promise<Identity> {
    const config = await this.configuration(provider);
    const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
      expectedState: checks.state,
      expectedNonce: checks.nonce,
      pkceCodeVerifier: checks.verifier,
      idTokenExpected: true,
    });
    const token = tokens.claims()!;
    let claims: Record<string, unknown> = token;
    // Some providers (Authelia) leave these out of the ID token.
    if ((claims.email === undefined || claims.email_verified === undefined) && config.serverMetadata().userinfo_endpoint) {
      claims = { ...claims, ...(await oidc.fetchUserInfo(config, tokens.access_token, token.sub)) };
    }
    return {
      issuer: provider.issuer,
      subject: token.sub,
      email: typeof claims.email === 'string' ? claims.email : null,
      emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    };
  }

  private configuration(p: LoginProvider): Promise<oidc.Configuration> {
    const key = `${p.issuer} ${p.client_id} ${p.updated_at.getTime()}`;
    if (this.discovered?.key === key && this.discovered.until > Date.now()) return this.discovered.config;
    const config = this.discover(p.issuer, p.client_id, this.sealer.open<string>(p.client_secret)).then((c) => {
      const { issuer } = c.serverMetadata();
      if (issuer !== p.issuer) throw new Error(`The login provider now calls itself ${issuer}, not ${p.issuer}`);
      return c;
    });
    const entry = { key, until: Date.now() + DISCOVERY_TTL_MS, config };
    this.discovered = entry;
    config.catch(() => {
      if (this.discovered === entry) this.discovered = null; // Ask again next time.
    });
    return config;
  }

  private async discover(address: string, clientId: string, secret: string | undefined): Promise<oidc.Configuration> {
    const url = new URL(address);
    if (!url.pathname.includes('/.well-known/')) {
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    }
    const options: oidc.DiscoveryRequestOptions = {
      timeout: TIMEOUT_SECONDS,
      [oidc.customFetch]: this.fetchImpl as oidc.CustomFetch,
      // Only for a provider an admin entered with http://, on a home network.
      execute: url.protocol === 'http:' ? [oidc.allowInsecureRequests] : [],
    };
    const found = await oidc.discovery(url, clientId, undefined, undefined, options);
    const methods = found.serverMetadata().token_endpoint_auth_methods_supported;
    // The standard's default is "basic", but where both are on offer "post" has fewer pitfalls:
    // providers disagree on how to encode special characters in the header.
    const auth = methods?.includes('client_secret_post') ? oidc.ClientSecretPost(secret) : oidc.ClientSecretBasic(secret);
    const config = new oidc.Configuration(found.serverMetadata(), clientId, { [oidc.clockTolerance]: 60 }, auth);
    config.timeout = TIMEOUT_SECONDS;
    config[oidc.customFetch] = this.fetchImpl as oidc.CustomFetch;
    if (url.protocol === 'http:') oidc.allowInsecureRequests(config);
    return config;
  }
}
