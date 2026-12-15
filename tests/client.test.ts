import { describe, expect, it } from 'vitest';
import { GitHubActionsClient } from '../src/github/client.js';
import { SourceError } from '../src/github/types.js';
import { DEMO_REPO } from './helpers.js';

interface Seen {
  url: string;
  headers: Record<string, string>;
  redirect: string | undefined;
}

function fakeFetch(handler: (url: string) => Response | Promise<Response>): {
  fetch: typeof fetch;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      redirect: init?.redirect,
    });
    return Promise.resolve(handler(url));
  };
  return { fetch: impl, seen };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const RUN = {
  id: 42,
  name: 'CI',
  workflow_id: 7,
  display_title: 'Fix cart',
  head_branch: 'main',
  head_sha: 'abc',
  event: 'push',
  status: 'completed',
  conclusion: 'failure',
  run_attempt: 2,
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:05:00Z',
  html_url: 'https://github.com/acme/shop-api/actions/runs/42',
};

async function errorOf(promise: Promise<unknown>): Promise<SourceError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SourceError) return error;
    throw error;
  }
  throw new Error('expected a SourceError');
}

describe('GitHubActionsClient', () => {
  it('lists runs with the token, API version and filters', async () => {
    const { fetch, seen } = fakeFetch(() => json({ total_count: 1, workflow_runs: [RUN] }));
    const client = new GitHubActionsClient({ token: 'tkn', fetch });
    const runs = await client.listRuns(DEMO_REPO, {
      branch: 'main',
      status: 'failure',
      perPage: 5,
      workflow: 'ci.yml',
    });
    expect(runs[0]).toMatchObject({ id: 42, workflowId: 7, runAttempt: 2, conclusion: 'failure' });
    const url = new URL(seen[0]?.url ?? '');
    expect(url.pathname).toBe('/repos/acme/shop-api/actions/workflows/ci.yml/runs');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      per_page: '5',
      branch: 'main',
      status: 'failure',
    });
    expect(seen[0]?.headers.authorization).toBe('Bearer tkn');
    expect(seen[0]?.headers['x-github-api-version']).toBe('2022-11-28');
  });

  it('pages through jobs and asks for the latest attempt by default', async () => {
    const jobs = (from: number, count: number): unknown[] =>
      Array.from({ length: count }, (_, i) => ({
        id: from + i,
        run_id: 42,
        name: `job ${String(from + i)}`,
        status: 'completed',
        conclusion: 'success',
      }));
    const { fetch, seen } = fakeFetch((url) => {
      const page = new URL(url).searchParams.get('page');
      return json({ total_count: 130, jobs: page === '1' ? jobs(1, 100) : jobs(101, 30) });
    });
    const client = new GitHubActionsClient({ fetch });
    expect(await client.listJobs(DEMO_REPO, 42)).toHaveLength(130);
    expect(seen).toHaveLength(2);
    expect(new URL(seen[0]?.url ?? '').searchParams.get('filter')).toBe('latest');

    const { fetch: fetch2, seen: seen2 } = fakeFetch(() => json({ total_count: 0, jobs: [] }));
    await new GitHubActionsClient({ fetch: fetch2 }).listJobs(DEMO_REPO, 42, 1);
    expect(new URL(seen2[0]?.url ?? '').pathname).toBe(
      '/repos/acme/shop-api/actions/runs/42/attempts/1/jobs',
    );
  });

  it('follows the log redirect itself and does not send the token to the download host', async () => {
    const { fetch, seen } = fakeFetch((url) =>
      url.startsWith('https://api.github.com')
        ? new Response(null, {
            status: 302,
            headers: { location: 'https://logs.example.net/job/9?sig=x' },
          })
        : new Response('line one\nline two\n'),
    );
    const client = new GitHubActionsClient({ token: 'tkn', fetch });
    expect(await client.getJobLog(DEMO_REPO, 9)).toBe('line one\nline two\n');
    expect(seen[0]?.redirect).toBe('manual');
    expect(seen[0]?.headers.authorization).toBe('Bearer tkn');
    expect(seen[1]?.url).toBe('https://logs.example.net/job/9?sig=x');
    expect(seen[1]?.headers.authorization).toBeUndefined();
  });

  it('refuses a redirect to plain http', async () => {
    const { fetch } = fakeFetch(
      () => new Response(null, { status: 302, headers: { location: 'http://logs.example.net/x' } }),
    );
    const error = await errorOf(new GitHubActionsClient({ fetch }).getJobLog(DEMO_REPO, 9));
    expect(error.code).toBe('bad_response');
  });

  it('keeps only the end of a very large log and says so', async () => {
    const big = Array.from({ length: 4000 }, (_, i) => `line ${String(i)}`).join('\n');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(big);
        for (let i = 0; i < bytes.length; i += 1000)
          controller.enqueue(bytes.subarray(i, i + 1000));
        controller.close();
      },
    });
    const { fetch } = fakeFetch(() => new Response(body));
    const text = await new GitHubActionsClient({ fetch, maxLogBytes: 2000 }).getJobLog(
      DEMO_REPO,
      1,
    );
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^##\[warning\]ci-doctor: this log was larger than/);
    expect(lines.at(-1)).toBe('line 3999');
    expect(lines[1]).toMatch(/^line \d+$/);
    expect(Buffer.byteLength(text)).toBeLessThan(2200);
  });

  it.each([
    [401, {}, 'unauthorized'],
    [403, {}, 'forbidden'],
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456000' }, 'rate_limited'],
    [429, { 'retry-after': '30' }, 'rate_limited'],
    [404, {}, 'not_found'],
    [410, {}, 'logs_expired'],
    [502, {}, 'upstream'],
  ] as const)('maps HTTP %i to %s', async (status, headers, code) => {
    const { fetch } = fakeFetch(() => json({ message: 'no' }, status, headers));
    const error = await errorOf(new GitHubActionsClient({ fetch }).getRun(DEMO_REPO, 1));
    expect(error.code).toBe(code);
    expect(error.message).not.toContain('no"');
  });

  it('says when to retry after a rate limit, and suggests a token when there is none', async () => {
    const { fetch } = fakeFetch(() => json({}, 429, { 'retry-after': '30' }));
    const error = await errorOf(new GitHubActionsClient({ fetch }).getRun(DEMO_REPO, 1));
    expect(error.message).toContain('30 seconds');
    expect(error.message).toContain('GITHUB_TOKEN');
  });

  it('rejects a response that does not match the schema', async () => {
    const { fetch } = fakeFetch(() => json({ workflow_runs: [{ id: 'not a number' }] }));
    const error = await errorOf(
      new GitHubActionsClient({ fetch }).listRuns(DEMO_REPO, { perPage: 1 }),
    );
    expect(error.code).toBe('bad_response');
  });

  it('turns a network failure into an upstream error', async () => {
    const failing = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    const error = await errorOf(new GitHubActionsClient({ fetch: failing }).getRun(DEMO_REPO, 1));
    expect(error.code).toBe('upstream');
  });

  it('escapes the owner and repository in the path', async () => {
    const { fetch, seen } = fakeFetch(() => json(RUN));
    await new GitHubActionsClient({ fetch, baseUrl: 'https://ghe.example.com/api/v3/' }).getRun(
      { owner: 'a b', repo: 'c' },
      1,
    );
    expect(seen[0]?.url).toBe('https://ghe.example.com/api/v3/repos/a%20b/c/actions/runs/1');
  });
});
