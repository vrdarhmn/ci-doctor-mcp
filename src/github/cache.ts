/**
 * An in-memory cache in front of an {@link ActionsSource}.
 *
 * Finished runs and their logs never change, so they can be kept for a while; the list of
 * recent runs changes often, so it is kept only briefly. The cache has an entry limit and a
 * byte limit for logs, so a long-running server cannot grow without bound.
 */
import type { ActionsSource, Job, ListRunsOptions, RepoRef, WorkflowRun } from './types.js';

interface Entry<V> {
  value: V;
  expires: number;
  size: number;
}

export class TtlCache<V> {
  private readonly map = new Map<string, Entry<V>>();
  private total = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxSize = Number.POSITIVE_INFINITY,
    private readonly sizeOf: (value: V) => number = () => 1,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      this.delete(key);
      return undefined;
    }
    // Refresh recency.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    const size = this.sizeOf(value);
    this.delete(key);
    if (size > this.maxSize) return;
    this.map.set(key, { value, expires: this.now() + ttlMs, size });
    this.total += size;
    while (this.map.size > this.maxEntries || this.total > this.maxSize) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
  }

  get size(): number {
    return this.map.size;
  }

  private delete(key: string): void {
    const entry = this.map.get(key);
    if (!entry) return;
    this.map.delete(key);
    this.total -= entry.size;
  }
}

export interface CacheTtls {
  runsMs: number;
  runMs: number;
  jobsMs: number;
  logsMs: number;
}

const DEFAULT_TTLS: CacheTtls = {
  runsMs: 30_000,
  runMs: 60_000,
  jobsMs: 10 * 60_000,
  logsMs: 60 * 60_000,
};

function repoKey(repo: RepoRef): string {
  return `${repo.owner}/${repo.repo}`.toLowerCase();
}

export class CachedSource implements ActionsSource {
  private readonly runs = new TtlCache<WorkflowRun[]>(200);
  private readonly run = new TtlCache<WorkflowRun>(500);
  private readonly jobs = new TtlCache<Job[]>(500);
  private readonly logs: TtlCache<string>;
  private readonly ttls: CacheTtls;

  constructor(
    private readonly inner: ActionsSource,
    options: { ttls?: Partial<CacheTtls>; maxLogBytes?: number } = {},
  ) {
    this.ttls = { ...DEFAULT_TTLS, ...options.ttls };
    this.logs = new TtlCache<string>(200, options.maxLogBytes ?? 64 * 1024 * 1024, (text) =>
      Buffer.byteLength(text),
    );
  }

  async listRuns(repo: RepoRef, options: ListRunsOptions): Promise<WorkflowRun[]> {
    const key = JSON.stringify([
      repoKey(repo),
      options.branch,
      options.workflow,
      options.status,
      options.perPage,
    ]);
    const hit = this.runs.get(key);
    if (hit) return hit;
    const value = await this.inner.listRuns(repo, options);
    this.runs.set(key, value, this.ttls.runsMs);
    return value;
  }

  async getRun(repo: RepoRef, runId: number): Promise<WorkflowRun> {
    const key = `${repoKey(repo)}#${String(runId)}`;
    const hit = this.run.get(key);
    if (hit) return hit;
    const value = await this.inner.getRun(repo, runId);
    // A run that is still going can change; keep it only briefly.
    this.run.set(key, value, value.status === 'completed' ? this.ttls.runMs : 5_000);
    return value;
  }

  async listJobs(repo: RepoRef, runId: number, attempt?: number): Promise<Job[]> {
    const key = `${repoKey(repo)}#${String(runId)}@${attempt === undefined ? 'latest' : String(attempt)}`;
    const hit = this.jobs.get(key);
    if (hit) return hit;
    const value = await this.inner.listJobs(repo, runId, attempt);
    const finished = value.every((j) => j.status === 'completed');
    // "Latest" can move when someone re-runs; a numbered attempt that is finished cannot.
    const ttl = !finished ? 5_000 : attempt === undefined ? this.ttls.runsMs : this.ttls.jobsMs;
    this.jobs.set(key, value, ttl);
    return value;
  }

  async getJobLog(repo: RepoRef, jobId: number): Promise<string> {
    const key = `${repoKey(repo)}#job${String(jobId)}`;
    const hit = this.logs.get(key);
    if (hit !== undefined) return hit;
    const value = await this.inner.getJobLog(repo, jobId);
    this.logs.set(key, value, this.ttls.logsMs);
    return value;
  }
}
