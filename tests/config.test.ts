import { describe, expect, it } from 'vitest';
import { DEMO_FIXTURES, loadHttpConfig, loadSourceConfig } from '../src/config.js';
import { CachedSource } from '../src/github/cache.js';
import { FixtureSource } from '../src/github/fixtures.js';
import { DEMO } from './helpers.js';

const TOKEN = 'x'.repeat(40);

describe('loadSourceConfig', () => {
  it('points the demo at the bundled data', () => {
    expect(DEMO_FIXTURES).toBe(DEMO);
    const config = loadSourceConfig({}, { demo: true });
    expect(config.kind).toBe('fixtures');
    expect(config.source).toBeInstanceOf(FixtureSource);
  });

  it('uses GitHub behind a cache, and notes whether there is a token', () => {
    expect(loadSourceConfig({})).toMatchObject({ kind: 'github', hasToken: false });
    const config = loadSourceConfig({ GH_TOKEN: 'abc', CI_DOCTOR_ALLOWED_REPOS: 'acme/*' });
    expect(config).toMatchObject({ kind: 'github', hasToken: true });
    expect(config.source).toBeInstanceOf(CachedSource);
    expect(config.policy.describe()).toBe('acme/*');
  });

  it('rejects a bad log size', () => {
    expect(() => loadSourceConfig({ CI_DOCTOR_MAX_LOG_MB: '-1' })).toThrow(/positive number/);
  });
});

describe('loadHttpConfig', () => {
  const demo = loadSourceConfig({}, { demo: true });
  const github = loadSourceConfig({ CI_DOCTOR_ALLOWED_REPOS: 'acme/*' });

  it('defaults to loopback with no auth', () => {
    const config = loadHttpConfig({}, demo);
    expect(config.host).toBe('127.0.0.1');
    expect(config.publicUrl.href).toBe('http://127.0.0.1:3333/mcp');
    expect(config.allowedHosts).toEqual(['127.0.0.1', 'localhost', '[::1]']);
    expect(config.staticToken).toBeUndefined();
  });

  it('refuses to serve without auth beyond loopback', () => {
    expect(() => loadHttpConfig({ CI_DOCTOR_HOST: '0.0.0.0' }, demo)).toThrow(
      /without authentication/,
    );
  });

  it('needs an allow-list when reading GitHub', () => {
    expect(() => loadHttpConfig({}, loadSourceConfig({}))).toThrow(/CI_DOCTOR_ALLOWED_REPOS/);
    expect(() => loadHttpConfig({}, github)).not.toThrow();
  });

  it('needs an https public URL beyond loopback', () => {
    const env = { CI_DOCTOR_HOST: '0.0.0.0', CI_DOCTOR_HTTP_TOKEN: TOKEN };
    expect(() => loadHttpConfig(env, github)).toThrow(/https/);
    const config = loadHttpConfig(
      { ...env, CI_DOCTOR_PUBLIC_URL: 'https://ci.example.com/mcp' },
      github,
    );
    expect(config.allowedHosts).toEqual(['ci.example.com']);
    expect(config.allowedOrigins).toEqual(['ci.example.com']);
  });

  it('takes one kind of auth, not both', () => {
    expect(() =>
      loadHttpConfig(
        { CI_DOCTOR_HTTP_TOKEN: TOKEN, CI_DOCTOR_OAUTH_ISSUER: 'https://auth.example.com' },
        demo,
      ),
    ).toThrow(/not both/);
  });

  it('defaults the OAuth audience to the public URL', () => {
    const config = loadHttpConfig(
      {
        CI_DOCTOR_OAUTH_ISSUER: 'https://auth.example.com',
        CI_DOCTOR_PUBLIC_URL: 'https://ci.example.com/mcp',
        CI_DOCTOR_HOST: '0.0.0.0',
      },
      github,
    );
    expect(config.oauth).toEqual({
      issuer: 'https://auth.example.com',
      audience: 'https://ci.example.com/mcp',
      allowInsecureIssuer: false,
    });
  });

  it.each([
    [{ CI_DOCTOR_PORT: '99999' }, /port/],
    [{ CI_DOCTOR_PORT: 'abc' }, /positive number/],
    [{ CI_DOCTOR_PUBLIC_URL: 'http://127.0.0.1:3333/other' }, /end in \/mcp/],
  ])('rejects %j', (env, message) => {
    expect(() => loadHttpConfig(env, demo)).toThrow(message);
  });
});
