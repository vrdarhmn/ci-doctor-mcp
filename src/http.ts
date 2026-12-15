/**
 * The Streamable HTTP endpoint, as a web-standard `fetch` handler plus a Node server.
 *
 * Request order: health check, Host and Origin checks (against DNS rebinding), OAuth
 * discovery documents, the bearer-token gate, then the MCP handler. The MCP handler serves
 * both the 2026-07-28 protocol and, statelessly, older clients.
 */
import { createServer as createNodeServer, type Server } from 'node:http';
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  hostHeaderValidationResponse,
  oauthMetadataResponse,
  originValidationResponse,
  requireBearerAuth,
  type AuthInfo,
  type AuthMetadataOptions,
  type OAuthTokenVerifier,
} from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { REQUIRED_SCOPE } from './auth.js';
import { createServer, type ServerDeps } from './server.js';

export const MCP_PATH = '/mcp';

export interface HttpAuth {
  verifier: OAuthTokenVerifier;
  /** Present for OAuth: the discovery documents to serve. */
  metadata?: AuthMetadataOptions | undefined;
}

export interface HttpOptions {
  /** The public URL of the MCP endpoint, for example https://ci-doctor.example.com/mcp. */
  publicUrl: URL;
  /** Hostnames accepted in the Host header. */
  allowedHosts: string[];
  /** Hostnames accepted in a browser Origin header. Requests without Origin are allowed. */
  allowedOrigins: string[];
  auth?: HttpAuth | undefined;
}

export interface HttpApp {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function createHttpApp(deps: ServerDeps, options: HttpOptions): HttpApp {
  const mcp = createMcpHandler(() => createServer(deps), { legacy: 'stateless' });
  const resourceMetadataUrl = options.auth?.metadata
    ? getOAuthProtectedResourceMetadataUrl(options.publicUrl)
    : undefined;
  const gate = options.auth
    ? requireBearerAuth({
        verifier: options.auth.verifier,
        requiredScopes: [REQUIRED_SCOPE],
        resourceMetadataUrl,
        expectedResource: options.auth.metadata ? options.publicUrl : undefined,
      })
    : undefined;

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === '/healthz' && request.method === 'GET') return json(200, { ok: true });

      const badHost = hostHeaderValidationResponse(request, options.allowedHosts);
      if (badHost) return badHost;
      const badOrigin = originValidationResponse(request, options.allowedOrigins);
      if (badOrigin) return badOrigin;

      if (options.auth?.metadata) {
        const discovery = oauthMetadataResponse(request, options.auth.metadata);
        if (discovery) return discovery;
      }
      if (url.pathname !== MCP_PATH) return json(404, { error: 'not_found' });

      let authInfo: AuthInfo | undefined;
      if (gate) {
        const result = await gate(request);
        if (result instanceof Response) return result;
        authInfo = result;
      }
      return mcp.fetch(request, { authInfo });
    },
    close: () => mcp.close(),
  };
}

export interface RunningServer {
  url: URL;
  server: Server;
  close(): Promise<void>;
}

/** Serve the app on a Node HTTP server. Port 0 picks a free port (used by tests). */
export async function listen(app: HttpApp, host: string, port: number): Promise<RunningServer> {
  const handler = toNodeHandler(
    { fetch: (request) => app.fetch(request) },
    { maxRequestBodySize: 1024 * 1024 },
  );
  const server = createNodeServer((req, res) => {
    void handler(req, res);
  });
  // Slow clients should not hold connections open forever.
  server.requestTimeout = 60_000;
  server.headersTimeout = 20_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const shownHost = host.includes(':') ? `[${host}]` : host;
  return {
    url: new URL(`http://${shownHost}:${String(actualPort)}${MCP_PATH}`),
    server,
    async close() {
      await app.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
}
