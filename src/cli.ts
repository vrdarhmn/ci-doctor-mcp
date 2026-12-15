#!/usr/bin/env node
/**
 * ci-doctor-mcp command line.
 *
 *   ci-doctor-mcp              stdio MCP server (the default; what Claude Desktop and Claude Code run)
 *   ci-doctor-mcp demo         stdio server over bundled sample runs, no token needed
 *   ci-doctor-mcp http         Streamable HTTP server (see README for the environment variables)
 *   ci-doctor-mcp diagnose-log <file|->   diagnose one saved log and print JSON
 *
 * Everything human-readable goes to stderr: on stdio, stdout belongs to the protocol.
 */
import { readFile } from 'node:fs/promises';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { setUpOAuth, staticTokenVerifier } from './auth.js';
import { loadHttpConfig, loadSourceConfig, type SourceConfig } from './config.js';
import { createHttpApp, listen, type HttpAuth } from './http.js';
import { diagnoseLog } from './logs/diagnose.js';
import { createServer } from './server.js';
import { VERSION } from './version.js';

const HELP = `ci-doctor-mcp ${VERSION}: answers "why did this GitHub Actions build fail?" over MCP.

Usage:
  ci-doctor-mcp [stdio]              Run the MCP server on stdin/stdout.
  ci-doctor-mcp demo                 Same, over bundled sample runs (repo acme/shop-api).
  ci-doctor-mcp http [--demo]        Run the MCP server over Streamable HTTP.
  ci-doctor-mcp diagnose-log <file>  Diagnose one saved job log ("-" reads stdin).

Environment:
  GITHUB_TOKEN               Token with "Actions: read" (needed for private repos).
  CI_DOCTOR_ALLOWED_REPOS    Comma-separated owner/repo or owner/* (required for http).
  CI_DOCTOR_HOST, _PORT      HTTP bind address (default 127.0.0.1:3333).
  CI_DOCTOR_HTTP_TOKEN       Shared bearer token for http, 32+ characters.
  CI_DOCTOR_OAUTH_ISSUER     OAuth issuer for http, instead of a shared token.
  CI_DOCTOR_PUBLIC_URL       Public https URL of the /mcp endpoint.
`;

function log(message: string): void {
  process.stderr.write(`[ci-doctor] ${message}\n`);
}

function describeSource(config: SourceConfig): string {
  if (config.kind === 'fixtures') return 'recorded sample runs';
  return config.hasToken
    ? 'GitHub (with token)'
    : 'GitHub (no token: public repos only, low rate limit)';
}

async function readInput(file: string): Promise<string> {
  if (file !== '-') return readFile(file, 'utf8');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function runStdio(config: SourceConfig): void {
  const handle = serveStdio(() => createServer(config), {
    legacy: 'serve',
    onerror: (error) => {
      log(`error: ${error.message}`);
    },
  });
  log(`stdio server ready, reading from ${describeSource(config)}.`);
  const stop = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function runHttp(config: SourceConfig): Promise<void> {
  const http = loadHttpConfig(process.env, config);
  let auth: HttpAuth | undefined;
  if (http.staticToken) {
    auth = { verifier: staticTokenVerifier(http.staticToken) };
  } else if (http.oauth) {
    const { verifier, metadata } = await setUpOAuth(http.oauth);
    auth = {
      verifier,
      metadata: {
        oauthMetadata: metadata,
        resourceServerUrl: http.publicUrl,
        scopesSupported: ['ci:read'],
        resourceName: 'CI Doctor',
        dangerouslyAllowInsecureIssuerUrl: http.oauth.allowInsecureIssuer,
      },
    };
  }
  const app = createHttpApp(config, {
    publicUrl: http.publicUrl,
    allowedHosts: http.allowedHosts,
    allowedOrigins: http.allowedOrigins,
    auth,
  });
  const running = await listen(app, http.host, http.port);
  const mode = http.staticToken ? 'shared token' : http.oauth ? 'OAuth' : 'no auth (loopback only)';
  log(`HTTP server on ${running.url.href} (${mode}), reading from ${describeSource(config)}.`);
  const stop = () => {
    void running.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function main(argv: string[]): Promise<number> {
  const [command = 'stdio', ...rest] = argv;
  switch (command) {
    case '--help':
    case '-h':
    case 'help':
      process.stdout.write(HELP);
      return 0;
    case '--version':
    case '-v':
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case 'stdio':
      runStdio(loadSourceConfig(process.env));
      return -1;
    case 'demo':
      runStdio(loadSourceConfig(process.env, { demo: true }));
      return -1;
    case 'http':
      await runHttp(loadSourceConfig(process.env, { demo: rest.includes('--demo') }));
      return -1;
    case 'diagnose-log': {
      const file = rest[0];
      if (!file) {
        log('Usage: ci-doctor-mcp diagnose-log <file|->');
        return 2;
      }
      process.stdout.write(`${JSON.stringify(diagnoseLog(await readInput(file)), null, 2)}\n`);
      return 0;
    }
    default:
      log(`Unknown command "${command}".`);
      process.stderr.write(HELP);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    // -1 means a server is running; leave the process alive.
    if (code >= 0) process.exitCode = code;
  },
  (error: unknown) => {
    log(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
