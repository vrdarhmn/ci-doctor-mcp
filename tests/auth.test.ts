import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type JWK } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  jwtVerifier,
  metadataUrls,
  REQUIRED_SCOPE,
  setUpOAuth,
  staticTokenVerifier,
} from '../src/auth.js';

const ISSUER = 'https://auth.example.com';
const AUDIENCE = 'https://ci.example.com/mcp';

async function keys() {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
  return { privateKey, jwks: createLocalJWKSet({ keys: [jwk] }) };
}

function sign(
  privateKey: Parameters<SignJWT['sign']>[0],
  claims: Record<string, unknown>,
  options: { exp?: string | null; iss?: string; aud?: string } = {},
) {
  let jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? AUDIENCE)
    .setSubject('user-1')
    .setIssuedAt();
  if (options.exp !== null) jwt = jwt.setExpirationTime(options.exp ?? '5m');
  return jwt.sign(privateKey);
}

describe('staticTokenVerifier', () => {
  const secret = 's'.repeat(40);

  it('accepts the configured token with the required scope', async () => {
    const info = await staticTokenVerifier(secret).verifyAccessToken(secret);
    expect(info.scopes).toEqual([REQUIRED_SCOPE]);
    expect(info.expiresAt).toBeGreaterThan(Date.now() / 1000);
  });

  it('rejects any other token, including prefixes', async () => {
    const verifier = staticTokenVerifier(secret);
    await expect(verifier.verifyAccessToken('wrong')).rejects.toThrow();
    await expect(verifier.verifyAccessToken(secret.slice(0, 39))).rejects.toThrow();
  });

  it('refuses a short token', () => {
    expect(() => staticTokenVerifier('short')).toThrow(/at least 32/);
  });
});

describe('jwtVerifier', () => {
  it('accepts a valid token and reads its scopes and client', async () => {
    const { privateKey, jwks } = await keys();
    const verifier = jwtVerifier(jwks, { issuer: ISSUER, audience: AUDIENCE });
    const info = await verifier.verifyAccessToken(
      await sign(privateKey, { scope: 'ci:read other', client_id: 'app-1' }),
    );
    expect(info).toMatchObject({ clientId: 'app-1', scopes: ['ci:read', 'other'] });
    expect(info.resource?.href).toBe(AUDIENCE);
    const scp = await verifier.verifyAccessToken(await sign(privateKey, { scp: ['ci:read'] }));
    expect(scp.scopes).toEqual(['ci:read']);
  });

  it.each([
    ['another issuer', { iss: 'https://evil.example.com' }],
    ['another audience', { aud: 'https://other.example.com/mcp' }],
    ['an expired token', { exp: '-1m' }],
    ['a token without exp', { exp: null }],
  ] as const)('rejects %s', async (_name, options) => {
    const { privateKey, jwks } = await keys();
    const verifier = jwtVerifier(jwks, { issuer: ISSUER, audience: AUDIENCE });
    await expect(
      verifier.verifyAccessToken(await sign(privateKey, { scope: 'ci:read' }, options)),
    ).rejects.toThrow(/invalid or expired/);
  });

  it('rejects a token signed by another key, and a symmetric one', async () => {
    const { jwks } = await keys();
    const other = await keys();
    const verifier = jwtVerifier(jwks, { issuer: ISSUER, audience: AUDIENCE });
    await expect(
      verifier.verifyAccessToken(await sign(other.privateKey, { scope: 'ci:read' })),
    ).rejects.toThrow();
    const hs = await new SignJWT({ scope: 'ci:read' })
      .setProtectedHeader({ alg: 'HS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('a-shared-secret-of-enough-length!!'));
    await expect(verifier.verifyAccessToken(hs)).rejects.toThrow();
  });
});

describe('setUpOAuth', () => {
  it('builds the RFC 8414 and OpenID discovery URLs', () => {
    expect(metadataUrls('https://auth.example.com/tenant1/')).toEqual([
      'https://auth.example.com/.well-known/oauth-authorization-server/tenant1',
      'https://auth.example.com/tenant1/.well-known/openid-configuration',
    ]);
  });

  const serve = (docs: Record<string, unknown>) =>
    ((input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      const body = docs[url];
      return Promise.resolve(
        body ? new Response(JSON.stringify(body)) : new Response('', { status: 404 }),
      );
    }) as typeof fetch;

  it('reads the metadata, falling back to the OpenID document', async () => {
    const doc = {
      issuer: ISSUER,
      jwks_uri: `${ISSUER}/jwks`,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      response_types_supported: ['code'],
    };
    const setup = await setUpOAuth({
      issuer: ISSUER,
      audience: AUDIENCE,
      fetch: serve({ [`${ISSUER}/.well-known/openid-configuration`]: doc }),
    });
    expect(setup.metadata.issuer).toBe(ISSUER);
  });

  it('rejects metadata that names another issuer', async () => {
    const fetch = serve({
      [`${ISSUER}/.well-known/oauth-authorization-server`]: {
        issuer: 'https://evil.example.com',
        jwks_uri: 'https://evil.example.com/jwks',
      },
    });
    await expect(setUpOAuth({ issuer: ISSUER, audience: AUDIENCE, fetch })).rejects.toThrow(
      /says its issuer/,
    );
  });

  it('rejects metadata without keys, a missing document and a plain-http issuer', async () => {
    await expect(
      setUpOAuth({
        issuer: ISSUER,
        audience: AUDIENCE,
        fetch: serve({ [`${ISSUER}/.well-known/oauth-authorization-server`]: { issuer: ISSUER } }),
      }),
    ).rejects.toThrow(/jwks_uri/);
    await expect(
      setUpOAuth({ issuer: ISSUER, audience: AUDIENCE, fetch: serve({}) }),
    ).rejects.toThrow(/Could not read/);
    await expect(
      setUpOAuth({ issuer: 'http://auth.example.com', audience: AUDIENCE, fetch: serve({}) }),
    ).rejects.toThrow(/https/);
  });
});
