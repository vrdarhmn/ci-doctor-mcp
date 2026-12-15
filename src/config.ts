/** Settings from environment variables, checked once at start-up. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CachedSource } from './github/cache.js';
import { GitHubActionsClient } from './github/client.js';
import { FixtureSource } from './github/fixtures.js';
import type { ActionsSource } from './github/types.js';
import { RepoPolicy } from './policy.js';

export type Env = Record<string, string | undefined>;

/** The demo data that ships with the package. */
export const DEMO_FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'demo',
);

export interface SourceConfig {
  source: ActionsSource;
  policy: RepoPolicy;
  kind: 'github' | 'fixtures';
  hasToken: boolean;
}

function positiveNumber(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number.`);
  return value;
}

export function loadSourceConfig(env: Env, options: { demo?: boolean } = {}): SourceConfig {
  const fixtures = options.demo ? DEMO_FIXTURES : env.CI_DOCTOR_FIXTURES;
  const policy = RepoPolicy.fromList(env.CI_DOCTOR_ALLOWED_REPOS);
  if (fixtures) {
    return { source: new FixtureSource(fixtures), policy, kind: 'fixtures', hasToken: false };
  }
  const token = env.GITHUB_TOKEN || env.GH_TOKEN || undefined;
  const maxLogBytes = Math.round(positiveNumber(env, 'CI_DOCTOR_MAX_LOG_MB', 10) * 1024 * 1024);
  const client = new GitHubActionsClient({
    token,
    baseUrl: env.GITHUB_API_URL || undefined,
    maxLogBytes,
  });
  return { source: new CachedSource(client), policy, kind: 'github', hasToken: Boolean(token) };
}

export interface HttpConfig {
  host: string;
  port: number;
  publicUrl: URL;
  allowedHosts: string[];
  allowedOrigins: string[];
  staticToken: string | undefined;
  oauth: { issuer: string; audience: string; allowInsecureIssuer: boolean } | undefined;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host);
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadHttpConfig(env: Env, source: SourceConfig): HttpConfig {
  const host = env.CI_DOCTOR_HOST || '127.0.0.1';
  const port = positiveNumber(env, 'CI_DOCTOR_PORT', 3333);
  if (!Number.isInteger(port) || port > 65535)
    throw new Error('CI_DOCTOR_PORT must be a port number.');
  const shownHost = host.includes(':') ? `[${host}]` : host;
  const publicUrl = new URL(env.CI_DOCTOR_PUBLIC_URL || `http://${shownHost}:${String(port)}/mcp`);
  if (publicUrl.pathname !== '/mcp') throw new Error('CI_DOCTOR_PUBLIC_URL must end in /mcp.');

  const staticToken = env.CI_DOCTOR_HTTP_TOKEN || undefined;
  const issuer = env.CI_DOCTOR_OAUTH_ISSUER || undefined;
  if (staticToken && issuer) {
    throw new Error('Set either CI_DOCTOR_HTTP_TOKEN or CI_DOCTOR_OAUTH_ISSUER, not both.');
  }
  const oauth = issuer
    ? {
        issuer,
        audience: env.CI_DOCTOR_OAUTH_AUDIENCE || publicUrl.href,
        allowInsecureIssuer: env.CI_DOCTOR_ALLOW_INSECURE_ISSUER === '1',
      }
    : undefined;

  if (!staticToken && !oauth && !isLoopback(host)) {
    throw new Error(
      `Refusing to serve without authentication on ${host}. Set CI_DOCTOR_HTTP_TOKEN or CI_DOCTOR_OAUTH_ISSUER, or bind to 127.0.0.1.`,
    );
  }
  if (source.kind === 'github' && !source.policy.restricted) {
    throw new Error(
      'HTTP mode needs CI_DOCTOR_ALLOWED_REPOS (for example "my-org/*"), so the endpoint cannot be used to read other repositories with this token.',
    );
  }
  if (!isLoopback(host) && publicUrl.protocol !== 'https:' && env.CI_DOCTOR_ALLOW_HTTP !== '1') {
    throw new Error(
      'Set CI_DOCTOR_PUBLIC_URL to the https:// address clients use (TLS is expected in front of this server).',
    );
  }

  const allowedHosts = list(env.CI_DOCTOR_ALLOWED_HOSTS);
  if (allowedHosts.length === 0) {
    allowedHosts.push(publicUrl.hostname.replace(/^\[|\]$/g, ''));
    if (isLoopback(host)) allowedHosts.push('localhost', '127.0.0.1', '[::1]');
  }
  const allowedOrigins = list(env.CI_DOCTOR_ALLOWED_ORIGINS);
  if (allowedOrigins.length === 0) allowedOrigins.push(...allowedHosts);

  return {
    host,
    port,
    publicUrl,
    allowedHosts: [...new Set(allowedHosts)],
    allowedOrigins: [...new Set(allowedOrigins)],
    staticToken,
    oauth,
  };
}
