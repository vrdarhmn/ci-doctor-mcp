import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { jwtVerifier, staticTokenVerifier } from '../src/auth.js';
import { FixtureSource } from '../src/github/fixtures.js';
import { createHttpApp, listen, type HttpOptions } from '../src/http.js';
import { RepoPolicy } from '../src/policy.js';
import { DEMO } from './helpers.js';

const deps = { source: new FixtureSource(DEMO), policy: RepoPolicy.fromList('') };
const TOKEN = 't'.repeat(40);
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (stops.length > 0) await stops.pop()?.();
});

async function start(options: Partial<HttpOptions> = {}) {
  const app = createHttpApp(deps, {
    publicUrl: new URL('http://127.0.0.1/mcp'),
    allowedHosts: ['127.0.0.1', 'localhost'],
    allowedOrigins: ['localhost'],
    ...options,
  });
  const running = await listen(app, '127.0.0.1', 0);
  stops.push(() => running.close());
  return running;
}

async function connect(url: URL, token?: string, pin = true): Promise<Client> {
  const client = new Client(
    { name: 'test', version: '0' },
    pin ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  );
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : {},
  });
  await client.connect(transport);
  stops.push(() => client.close());
  return client;
}

describe('HTTP transport', () => {
  it.each([
    ['the 2026-07-28 protocol', true],
    ['older clients', false],
  ])('serves %s', async (_name, pin) => {
    const { url } = await start();
    const client = await connect(url, undefined, pin);
    const result = await client.callTool({
      name: 'list_failed_runs',
      arguments: { repo: 'acme/shop-api', limit: 1 },
    });
    expect((result.structuredContent as { runs: { id: number }[] }).runs[0]?.id).toBe(9006);
  });

  it('answers the health check and 404s other paths', async () => {
    const { url } = await start();
    expect((await fetch(new URL('/healthz', url))).status).toBe(200);
    expect((await fetch(new URL('/other', url))).status).toBe(404);
  });

  it('rejects an unknown Host or a foreign browser Origin', async () => {
    const app = createHttpApp(deps, {
      publicUrl: new URL('http://127.0.0.1/mcp'),
      allowedHosts: ['127.0.0.1'],
      allowedOrigins: ['localhost'],
    });
    stops.push(() => app.close());
    const evilHost = await app.fetch(
      new Request('http://evil.example.com/mcp', {
        method: 'POST',
        headers: { host: 'evil.example.com' },
      }),
    );
    expect(evilHost.status).toBe(403);
    const evilOrigin = await app.fetch(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: { host: '127.0.0.1', origin: 'https://evil.example.com' },
      }),
    );
    expect(evilOrigin.status).toBe(403);
  });

  it('requires the shared token when one is set', async () => {
    const { url } = await start({ auth: { verifier: staticTokenVerifier(TOKEN) } });
    const anonymous = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toMatch(/^Bearer/);
    await expect(connect(url, 'wrong'.repeat(10))).rejects.toThrow();
    const client = await connect(url, TOKEN);
    expect((await client.listTools()).tools).toHaveLength(4);
  });

  it('checks OAuth tokens for scope and audience and publishes resource metadata', async () => {
    const issuer = 'https://auth.example.com';
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
    // The SDK compares the token's audience with the public URL, so they must match.
    const publicUrl = new URL('http://127.0.0.1:3333/mcp');
    const sign = (scope: string, aud = publicUrl.href) =>
      new SignJWT({ scope })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setIssuer(issuer)
        .setAudience(aud)
        .setExpirationTime('5m')
        .sign(privateKey);

    const app = createHttpApp(deps, {
      publicUrl,
      allowedHosts: ['127.0.0.1'],
      allowedOrigins: [],
      auth: {
        verifier: jwtVerifier(createLocalJWKSet({ keys: [jwk] }), {
          issuer,
          audience: publicUrl.href,
        }),
        metadata: {
          oauthMetadata: {
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            response_types_supported: ['code'],
          },
          resourceServerUrl: publicUrl,
          scopesSupported: ['ci:read'],
          resourceName: 'CI Doctor',
        },
      },
    });
    stops.push(() => app.close());
    const post = (token?: string) =>
      app.fetch(
        new Request(publicUrl, {
          method: 'POST',
          headers: {
            host: publicUrl.host,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        }),
      );

    const challenge = await post();
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get('www-authenticate')).toContain('resource_metadata=');

    const prm = await app.fetch(
      new Request(new URL('/.well-known/oauth-protected-resource/mcp', publicUrl), {
        headers: { host: publicUrl.host },
      }),
    );
    expect(prm.status).toBe(200);
    const doc = (await prm.json()) as { resource: string; authorization_servers: string[] };
    expect(doc.authorization_servers).toContain(issuer);

    expect((await post(await sign('other'))).status).toBe(403);
    expect((await post(await sign('ci:read', 'https://elsewhere.example.com/mcp'))).status).toBe(
      401,
    );
    expect((await post(await sign('ci:read'))).status).toBe(200);
  });
});
