/**
 * A small client for the GitHub Actions REST API.
 *
 * It needs only read access (a fine-grained token with "Actions: read", or a classic token
 * with `repo` for private repositories). Every response is checked against a schema, so a
 * surprise from the API becomes a clear error instead of `undefined` deep in a tool.
 */
import * as z from 'zod/v4';
import {
  SourceError,
  type ActionsSource,
  type Job,
  type ListRunsOptions,
  type RepoRef,
  type WorkflowRun,
} from './types.js';

export interface GitHubClientOptions {
  token?: string | undefined;
  /** Defaults to https://api.github.com. Set it for GitHub Enterprise Server. */
  baseUrl?: string | undefined;
  /** Logs larger than this keep only their last bytes. Default 10 MB. */
  maxLogBytes?: number | undefined;
  /** Injected for tests. Defaults to the global fetch. */
  fetch?: typeof fetch | undefined;
  /** Milliseconds before a request is abandoned. Default 30 seconds. */
  timeoutMs?: number | undefined;
}

const RunSchema = z.object({
  id: z.number(),
  name: z.string().nullable().optional(),
  workflow_id: z.number(),
  display_title: z.string().nullable().optional(),
  head_branch: z.string().nullable().optional(),
  head_sha: z.string(),
  event: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  run_attempt: z.number().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  html_url: z.string(),
});

const RunsSchema = z.object({ workflow_runs: z.array(RunSchema) });

const JobSchema = z.object({
  id: z.number(),
  run_id: z.number(),
  run_attempt: z.number().optional(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  started_at: z.string().nullable().optional(),
  completed_at: z.string().nullable().optional(),
  html_url: z.string().nullable().optional(),
  steps: z
    .array(
      z.object({
        number: z.number(),
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
      }),
    )
    .optional(),
});

const JobsSchema = z.object({ total_count: z.number(), jobs: z.array(JobSchema) });

function toRun(raw: z.infer<typeof RunSchema>): WorkflowRun {
  return {
    id: raw.id,
    name: raw.name ?? '',
    workflowId: raw.workflow_id,
    displayTitle: raw.display_title ?? '',
    headBranch: raw.head_branch ?? null,
    headSha: raw.head_sha,
    event: raw.event,
    status: raw.status ?? 'unknown',
    conclusion: raw.conclusion,
    runAttempt: raw.run_attempt ?? 1,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    htmlUrl: raw.html_url,
  };
}

function toJob(raw: z.infer<typeof JobSchema>): Job {
  return {
    id: raw.id,
    runId: raw.run_id,
    runAttempt: raw.run_attempt ?? 1,
    name: raw.name,
    status: raw.status,
    conclusion: raw.conclusion,
    startedAt: raw.started_at ?? null,
    completedAt: raw.completed_at ?? null,
    htmlUrl: raw.html_url ?? '',
    steps: (raw.steps ?? []).map((s) => ({
      number: s.number,
      name: s.name,
      status: s.status,
      conclusion: s.conclusion,
    })),
  };
}

const MAX_JOB_PAGES = 5;

export class GitHubActionsClient implements ActionsSource {
  private readonly token: string | undefined;
  private readonly baseUrl: string;
  private readonly maxLogBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: GitHubClientOptions = {}) {
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.maxLogBytes = options.maxLogBytes ?? 10 * 1024 * 1024;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  async listRuns(repo: RepoRef, options: ListRunsOptions): Promise<WorkflowRun[]> {
    const params = new URLSearchParams({ per_page: String(options.perPage) });
    if (options.branch) params.set('branch', options.branch);
    if (options.status) params.set('status', options.status);
    const base = this.repoPath(repo);
    const path = options.workflow
      ? `${base}/actions/workflows/${encodeURIComponent(options.workflow)}/runs`
      : `${base}/actions/runs`;
    const body = await this.getJson(`${path}?${params.toString()}`, 'workflow runs');
    return this.parse(RunsSchema, body, 'workflow runs').workflow_runs.map(toRun);
  }

  async getRun(repo: RepoRef, runId: number): Promise<WorkflowRun> {
    const body = await this.getJson(`${this.repoPath(repo)}/actions/runs/${String(runId)}`, 'run');
    return toRun(this.parse(RunSchema, body, 'run'));
  }

  async listJobs(repo: RepoRef, runId: number, attempt?: number): Promise<Job[]> {
    const base = `${this.repoPath(repo)}/actions/runs/${String(runId)}`;
    const path =
      attempt === undefined ? `${base}/jobs` : `${base}/attempts/${String(attempt)}/jobs`;
    const jobs: Job[] = [];
    for (let page = 1; page <= MAX_JOB_PAGES; page++) {
      const params = new URLSearchParams({ per_page: '100', page: String(page) });
      if (attempt === undefined) params.set('filter', 'latest');
      const body = await this.getJson(`${path}?${params.toString()}`, 'jobs');
      const parsed = this.parse(JobsSchema, body, 'jobs');
      jobs.push(...parsed.jobs.map(toJob));
      if (jobs.length >= parsed.total_count || parsed.jobs.length < 100) break;
    }
    return jobs;
  }

  async getJobLog(repo: RepoRef, jobId: number): Promise<string> {
    const url = `${this.baseUrl}${this.repoPath(repo)}/actions/jobs/${String(jobId)}/logs`;
    // The API answers with a redirect to a short-lived download URL on another host.
    // Follow it by hand so the token is never sent to that host.
    const first = await this.request(url, { redirect: 'manual', auth: true }, 'job log');
    let response = first;
    if (first.status >= 300 && first.status < 400) {
      const location = first.headers.get('location');
      if (!location)
        throw new SourceError('bad_response', 'GitHub sent a redirect without a location.');
      const target = new URL(location, url);
      if (target.protocol !== 'https:' && !this.baseUrl.startsWith('http://')) {
        throw new SourceError(
          'bad_response',
          'GitHub redirected the log download to a non-HTTPS URL.',
        );
      }
      response = await this.request(
        target.toString(),
        { redirect: 'follow', auth: false },
        'job log',
      );
    }
    if (response.status === 410) {
      throw new SourceError('logs_expired', 'The logs for this job have expired or were deleted.');
    }
    await this.throwForStatus(response, 'job log');
    return this.readTail(response);
  }

  private repoPath(repo: RepoRef): string {
    return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
  }

  private async request(
    url: string,
    init: { redirect: 'manual' | 'follow'; auth: boolean },
    what: string,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'User-Agent': 'ci-doctor-mcp',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (init.auth) {
      headers.Accept = 'application/vnd.github+json';
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
    }
    try {
      return await this.fetchImpl(url, {
        headers,
        redirect: init.redirect,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason =
        error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'could not connect';
      throw new SourceError('upstream', `The request for the ${what} ${reason}.`);
    }
  }

  private async getJson(path: string, what: string): Promise<unknown> {
    const response = await this.request(
      `${this.baseUrl}${path}`,
      { redirect: 'follow', auth: true },
      what,
    );
    await this.throwForStatus(response, what);
    try {
      return await response.json();
    } catch {
      throw new SourceError('bad_response', `GitHub sent the ${what} in an unexpected format.`);
    }
  }

  private parse<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
    const result = schema.safeParse(body);
    if (!result.success) {
      throw new SourceError('bad_response', `GitHub sent the ${what} in an unexpected format.`);
    }
    return result.data;
  }

  private async throwForStatus(response: Response, what: string): Promise<void> {
    if (response.ok) return;
    // Drain the body so the connection can be reused.
    await response.text().catch(() => '');
    const status = response.status;
    const remaining = response.headers.get('x-ratelimit-remaining');
    if (status === 429 || (status === 403 && remaining === '0')) {
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      const retryAfter = Number(response.headers.get('retry-after'));
      let when = '';
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        when = ` Try again in ${String(retryAfter)} seconds.`;
      } else if (Number.isFinite(reset) && reset > 0) {
        when = ` The limit resets at ${new Date(reset * 1000).toISOString()}.`;
      }
      const hint = this.token ? '' : ' Set GITHUB_TOKEN for a much higher limit.';
      throw new SourceError('rate_limited', `GitHub's rate limit was reached.${when}${hint}`);
    }
    if (status === 401) {
      throw new SourceError('unauthorized', 'GitHub rejected the token. Check GITHUB_TOKEN.');
    }
    if (status === 403) {
      throw new SourceError(
        'forbidden',
        `The token cannot read the ${what}. It needs "Actions: read" on this repository.`,
      );
    }
    if (status === 404) {
      throw new SourceError(
        'not_found',
        `GitHub found no ${what} there. The repository may be private, or the id may be wrong.`,
      );
    }
    if (status === 410) {
      throw new SourceError('logs_expired', `The ${what} is no longer available.`);
    }
    throw new SourceError('upstream', `GitHub answered ${String(status)} for the ${what}.`);
  }

  /** Read the body, keeping only the last `maxLogBytes` bytes of a very large log. */
  private async readTail(response: Response): Promise<string> {
    if (!response.body) return '';
    const chunks: Uint8Array[] = [];
    let kept = 0;
    let dropped = false;
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      kept += value.byteLength;
      while (chunks.length > 1 && kept - (chunks[0]?.byteLength ?? 0) >= this.maxLogBytes) {
        kept -= chunks.shift()?.byteLength ?? 0;
        dropped = true;
      }
    }
    let bytes = Buffer.concat(chunks);
    if (bytes.byteLength > this.maxLogBytes) {
      bytes = bytes.subarray(bytes.byteLength - this.maxLogBytes);
      dropped = true;
    }
    let text = bytes.toString('utf8');
    if (dropped) {
      // Drop the partial first line, then say what happened.
      const newline = text.indexOf('\n');
      text = newline === -1 ? text : text.slice(newline + 1);
      const mb = (this.maxLogBytes / (1024 * 1024)).toFixed(1);
      text = `##[warning]ci-doctor: this log was larger than ${mb} MB, so only its end is shown.\n${text}`;
    }
    return text;
  }
}
