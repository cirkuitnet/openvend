import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { type MockRequest, FetchMock, json } from './helpers.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** A small OpenID provider behind the fetch mock. It checks what a real one checks. */
export class FakeProvider {
  readonly mock = new FetchMock();
  /** Who is logged in there, and what the ID token says about them. */
  claims: Record<string, unknown> = { sub: 'sub-sam', email: 'sam@example.com', email_verified: true };
  userinfo: Record<string, unknown> | null = null;
  tokenOverrides: Record<string, unknown> = {};
  authMethods: string[] | undefined = ['client_secret_post', 'client_secret_basic'];
  secret = 'provider secret/+';
  private readonly codes = new Map<string, URLSearchParams>();

  constructor(readonly issuer = 'https://id.example.com/app/openvend/') {
    const base = new URL(issuer).origin;
    const at = (path: string) => (r: MockRequest) => r.url.href === `${base}${path}`;
    const config = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
    this.mock
      .on((r) => r.url.href === config, () =>
        json({
          issuer: this.issuer,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          userinfo_endpoint: `${base}/userinfo`,
          jwks_uri: `${base}/jwks`,
          token_endpoint_auth_methods_supported: this.authMethods,
          id_token_signing_alg_values_supported: ['RS256'],
        }),
      )
      .on(at('/token'), (r) => this.token(r))
      .on(at('/userinfo'), (r) =>
        r.headers.get('authorization') === 'Bearer at' && this.userinfo ? json(this.userinfo) : json({ error: 'invalid_token' }, 401),
      );
  }

  /** What happens at the provider's login page. Returns the address it sends the browser back to. */
  approve(authorizeUrl: string): string {
    const q = new URL(authorizeUrl).searchParams;
    const code = randomBytes(8).toString('hex');
    this.codes.set(code, q);
    return `${q.get('redirect_uri')}?${new URLSearchParams({ code, state: q.get('state')! })}`;
  }

  private token(r: MockRequest): Response {
    const body = new URLSearchParams(r.body);
    const basic = r.headers.get('authorization');
    const secret = basic
      ? decodeURIComponent(Buffer.from(basic.slice(6), 'base64').toString().split(':')[1]!.replaceAll('+', '%20'))
      : body.get('client_secret');
    if (secret !== this.secret) return json({ error: 'invalid_client' }, 401);
    const asked = this.codes.get(body.get('code') ?? '');
    this.codes.delete(body.get('code') ?? '');
    const challenge = createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url');
    if (!asked || asked.get('code_challenge') !== challenge || asked.get('redirect_uri') !== body.get('redirect_uri')) {
      return json({ error: 'invalid_grant' }, 400);
    }
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: this.issuer,
      aud: asked.get('client_id'),
      iat: now,
      exp: now + 300,
      nonce: asked.get('nonce'),
      ...this.claims,
      ...this.tokenOverrides,
    };
    const input = `${b64({ alg: 'RS256' })}.${b64(claims)}`;
    const signature = sign('sha256', Buffer.from(input), privateKey).toString('base64url');
    return json({ access_token: 'at', token_type: 'Bearer', expires_in: 300, id_token: `${input}.${signature}` });
  }
}
