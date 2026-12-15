/**
 * Access control for the HTTP mode.
 *
 * Two ways to protect the endpoint:
 * - a shared bearer token (simple, for a private deployment), or
 * - OAuth 2.1 access tokens from an authorization server, checked locally as signed JWTs.
 *   The server publishes Protected Resource Metadata (RFC 9728) so MCP clients can find the
 *   authorization server from the 401 challenge.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthMetadata,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

export const REQUIRED_SCOPE = 'ci:read';
// Far in the future: the SDK rejects tokens without an expiry, and a static token has none.
const STATIC_TOKEN_EXPIRY = Math.floor(Date.UTC(2100, 0, 1) / 1000);
export const MIN_STATIC_TOKEN_LENGTH = 32;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function staticTokenVerifier(expected: string): OAuthTokenVerifier {
  if (expected.length < MIN_STATIC_TOKEN_LENGTH) {
    throw new Error(
      `The HTTP token must be at least ${String(MIN_STATIC_TOKEN_LENGTH)} characters.`,
    );
  }
  const expectedDigest = digest(expected);
  return {
    verifyAccessToken(token: string): Promise<AuthInfo> {
      // Compare digests so the comparison takes the same time whatever the token length.
      if (!timingSafeEqual(digest(token), expectedDigest)) {
        return Promise.reject(new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid token.'));
      }
      return Promise.resolve({
        token,
        clientId: 'static-token',
        scopes: [REQUIRED_SCOPE],
        expiresAt: STATIC_TOKEN_EXPIRY,
      });
    },
  };
}

// Only asymmetric algorithms: a shared-secret (HS256) token could be forged by anyone who
// learns the secret, and "none" is never acceptable.
const ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
];

export interface OAuthSettings {
  issuer: string;
  /** The value the authorization server puts in `aud` for this server, usually its URL. */
  audience: string;
  /** Allow an http:// issuer. Local testing only. */
  allowInsecureIssuer?: boolean | undefined;
  fetch?: typeof fetch | undefined;
}

export interface OAuthSetup {
  verifier: OAuthTokenVerifier;
  metadata: OAuthMetadata;
}

/** RFC 8414 well-known URL: the well-known part goes between the host and the issuer path. */
export function metadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  const origin = url.origin;
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    // OpenID Connect providers often publish only this one.
    `${origin}${path}/.well-known/openid-configuration`,
  ];
}

function scopesOf(payload: JWTPayload): string[] {
  const scope = payload.scope;
  if (typeof scope === 'string') return scope.split(' ').filter(Boolean);
  const scp = payload.scp;
  if (Array.isArray(scp)) return scp.filter((s): s is string => typeof s === 'string');
  if (typeof scp === 'string') return scp.split(' ').filter(Boolean);
  return [];
}

/** Fetch the authorization server's metadata, check it, and build a JWT verifier. */
export async function setUpOAuth(settings: OAuthSettings): Promise<OAuthSetup> {
  const issuerUrl = new URL(settings.issuer);
  if (issuerUrl.protocol !== 'https:' && !settings.allowInsecureIssuer) {
    throw new Error('The OAuth issuer must use https.');
  }
  const fetchImpl = settings.fetch ?? fetch;
  let metadata: OAuthMetadata | null = null;
  for (const url of metadataUrls(settings.issuer)) {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) }).catch(
      () => null,
    );
    if (!response?.ok) continue;
    metadata = (await response.json()) as OAuthMetadata;
    break;
  }
  if (!metadata)
    throw new Error(`Could not read the authorization server metadata for ${settings.issuer}.`);
  // RFC 8414 section 3.3: the issuer in the document must be the one we asked for.
  if (metadata.issuer !== settings.issuer) {
    throw new Error(
      `The authorization server says its issuer is "${metadata.issuer}", not "${settings.issuer}".`,
    );
  }
  const jwksUri = (metadata as { jwks_uri?: unknown }).jwks_uri;
  if (typeof jwksUri !== 'string')
    throw new Error('The authorization server metadata has no jwks_uri.');
  const jwks = createRemoteJWKSet(new URL(jwksUri));
  return { verifier: jwtVerifier(jwks, settings), metadata };
}

export function jwtVerifier(
  keys: JWTVerifyGetKey,
  settings: Pick<OAuthSettings, 'issuer' | 'audience'>,
): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          issuer: settings.issuer,
          audience: settings.audience,
          algorithms: ALGORITHMS,
          requiredClaims: ['exp'],
        }));
      } catch {
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          'The access token is invalid or expired.',
        );
      }
      const clientId =
        (typeof payload.client_id === 'string' && payload.client_id) ||
        (typeof payload.azp === 'string' && payload.azp) ||
        payload.sub ||
        'unknown';
      return {
        token,
        clientId,
        scopes: scopesOf(payload),
        expiresAt: payload.exp,
        // jwtVerify already checked the audience; report it so the SDK can compare it too.
        resource: new URL(settings.audience),
      };
    },
  };
}
