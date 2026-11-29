/**
 * Single sign-on: the OIDC authorisation-code flow with PKCE (S256), state and nonce, via openid-client. A user is
 * matched by their linked subject or by a verified email address, optionally restricted to allowed domains; the server
 * never creates accounts on its own (an instance admin does).
 */
import * as client from 'openid-client';
import type { OidcConfig } from './config.ts';

export interface OidcIdentity {
  subject: string;
  email: string;
  name: string | null;
}

export interface OidcService {
  label: string;
  /** Builds the provider URL and the values the callback must check. */
  start(redirectUri: string): Promise<{ url: string; state: string; nonce: string; codeVerifier: string }>;
  /** Exchanges the code (checking state, nonce and PKCE) and returns the verified identity. */
  finish(currentUrl: URL, checks: { state: string; nonce: string; codeVerifier: string }): Promise<OidcIdentity>;
}

export class OidcError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 = 400,
  ) {
    super(message);
  }
}

/** Plain http issuers are accepted only on loopback (development and tests). */
function loopbackHttp(issuer: URL): boolean {
  return issuer.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname);
}

/** Whether an email address's domain is allowed (any, when the list is empty). */
export function domainAllowed(email: string, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  const at = email.lastIndexOf('@');
  if (at < 1) return false;
  const domain = email.slice(at + 1).toLowerCase();
  return allowed.includes(domain);
}

/** A same-origin path to return to after sign-in; anything else (absolute URLs, `//host`, `/\host`) becomes `/`. */
export function safeReturnTo(value: string | undefined): string {
  if (!value || value.length > 1000) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return '/';
  return value;
}

export function createOidcService(config: OidcConfig): OidcService {
  let discovered: Promise<client.Configuration> | null = null;
  const issuer = new URL(config.issuer);
  const configuration = () => {
    discovered ??= client
      .discovery(
        issuer,
        config.clientId,
        config.clientSecret,
        undefined,
        loopbackHttp(issuer) ? { execute: [client.allowInsecureRequests] } : undefined,
      )
      .catch((error: unknown) => {
        discovered = null;
        throw error;
      });
    return discovered;
  };

  return {
    label: config.label,
    async start(redirectUri) {
      const conf = await configuration();
      const codeVerifier = client.randomPKCECodeVerifier();
      const state = client.randomState();
      const nonce = client.randomNonce();
      const url = client.buildAuthorizationUrl(conf, {
        redirect_uri: redirectUri,
        scope: 'openid email profile',
        response_type: 'code',
        code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: 'S256',
        state,
        nonce,
      });
      return { url: url.toString(), state, nonce, codeVerifier };
    },
    async finish(currentUrl, checks) {
      const conf = await configuration();
      let tokens;
      try {
        tokens = await client.authorizationCodeGrant(conf, currentUrl, {
          pkceCodeVerifier: checks.codeVerifier,
          expectedState: checks.state,
          expectedNonce: checks.nonce,
          idTokenExpected: true,
        });
      } catch (error) {
        throw new OidcError(`The identity provider's answer was refused: ${(error as Error).message}`);
      }
      const claims = tokens.claims();
      if (!claims) throw new OidcError('The identity provider returned no ID token.');
      const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : null;
      if (!email) throw new OidcError('The identity provider did not share an email address.', 403);
      if (claims.email_verified !== true) throw new OidcError('The email address is not verified.', 403);
      if (!domainAllowed(email, config.allowedDomains))
        throw new OidcError('This email domain may not sign in here.', 403);
      return {
        subject: `${claims.iss} ${claims.sub}`,
        email,
        name: typeof claims.name === 'string' ? claims.name : null,
      };
    },
  };
}
