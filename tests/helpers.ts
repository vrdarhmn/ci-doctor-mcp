import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SourceError,
  type ActionsSource,
  type Job,
  type ListRunsOptions,
  type RepoRef,
  type WorkflowRun,
} from '../src/github/types.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEMO = path.join(ROOT, 'fixtures', 'demo');
export const DEMO_REPO: RepoRef = { owner: 'acme', repo: 'shop-api' };

/**
 * Credentials assembled at run time, so no token-shaped string sits in the repository
 * (secret scanners would flag it, rightly).
 */
export const FAKE = {
  githubToken: 'ghp' + '_' + 'Ab3'.repeat(12),
  anthropicKey: 'sk' + '-ant-' + 'api03-' + 'x9Y'.repeat(10),
  awsKeyId: 'AK' + 'IA' + 'Q3EGRZ7B4N5K2W6T',
  jwt:
    'eyJ' +
    'hbGciOiJIUzI1NiJ9' +
    '.eyJ' +
    'zdWIiOiIxMjM0NTY3ODkwIn0' +
    '.' +
    'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
};

/** Write a log in the shape GitHub serves: timestamps, step groups and an exit line. */
export function makeLog(
  command: string,
  body: string[],
  options: { exitCode?: number | null; setup?: string[] } = {},
): string {
  const lines: string[] = [];
  let ms = 0;
  const emit = (text: string): void => {
    ms += 37;
    const stamp = new Date(Date.UTC(2026, 10, 3, 9, 14, 2) + ms)
      .toISOString()
      .replace('Z', '0000Z');
    lines.push(`${stamp} ${text}`);
  };
  emit('##[group]Set up job');
  for (const line of options.setup ?? ["Current runner version: '2.321.0'"]) emit(line);
  emit('##[endgroup]');
  emit(`##[group]Run ${command}`);
  emit(command);
  emit('shell: /usr/bin/bash -e {0}');
  emit('##[endgroup]');
  for (const line of body) emit(line);
  const exitCode = options.exitCode === undefined ? 1 : options.exitCode;
  if (exitCode !== null) emit(`##[error]Process completed with exit code ${String(exitCode)}.`);
  emit('Post job cleanup.');
  return `${lines.join('\n')}\n`;
}

export interface MemoryRun {
  run: Partial<WorkflowRun> & { id: number };
  attempts: Partial<Job>[][];
}

let nextJob = 1;

/** Build a job with sensible defaults. */
export function job(fields: Partial<Job> & { name: string }): Job {
  return {
    id: fields.id ?? nextJob++,
    runId: 0,
    runAttempt: 1,
    status: 'completed',
    conclusion: 'success',
    startedAt: null,
    completedAt: null,
    htmlUrl: '',
    steps: [],
    ...fields,
  };
}

/** An in-memory {@link ActionsSource} that also counts calls, for service and cache tests. */
export class MemorySource implements ActionsSource {
  readonly calls = { listRuns: 0, getRun: 0, listJobs: 0, getJobLog: 0 };
  private readonly runs: WorkflowRun[] = [];
  private readonly jobs = new Map<string, Job[]>();
  readonly logs = new Map<number, string>();

  addRun(run: Partial<WorkflowRun> & { id: number }, attempts: Job[][]): this {
    const full: WorkflowRun = {
      name: 'CI',
      workflowId: 1,
      displayTitle: `Run ${String(run.id)}`,
      headBranch: 'main',
      headSha: `sha${String(run.id)}`,
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      runAttempt: attempts.length,
      createdAt: new Date(Date.UTC(2026, 10, 1) + run.id * 60_000).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 10, 1) + run.id * 60_000).toISOString(),
      htmlUrl: `https://github.com/acme/shop-api/actions/runs/${String(run.id)}`,
      ...run,
    };
    this.runs.push(full);
    attempts.forEach((jobs, index) => {
      this.jobs.set(
        `${String(run.id)}@${String(index + 1)}`,
        jobs.map((j) => ({ ...j, runId: run.id, runAttempt: index + 1 })),
      );
    });
    return this;
  }

  listRuns(_repo: RepoRef, options: ListRunsOptions): Promise<WorkflowRun[]> {
    this.calls.listRuns++;
    return Promise.resolve(
      this.runs
        .filter((r) => !options.branch || r.headBranch === options.branch)
        .filter(
          (r) =>
            !options.status || options.status === 'completed' || r.conclusion === options.status,
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, options.perPage),
    );
  }

  getRun(_repo: RepoRef, runId: number): Promise<WorkflowRun> {
    this.calls.getRun++;
    const run = this.runs.find((r) => r.id === runId);
    return run ? Promise.resolve(run) : Promise.reject(new SourceError('not_found', 'no run'));
  }

  listJobs(_repo: RepoRef, runId: number, attempt?: number): Promise<Job[]> {
    this.calls.listJobs++;
    const run = this.runs.find((r) => r.id === runId);
    const jobs = this.jobs.get(`${String(runId)}@${String(attempt ?? run?.runAttempt ?? 1)}`);
    return jobs ? Promise.resolve(jobs) : Promise.reject(new SourceError('not_found', 'no jobs'));
  }

  getJobLog(_repo: RepoRef, jobId: number): Promise<string> {
    this.calls.getJobLog++;
    const log = this.logs.get(jobId);
    return log === undefined
      ? Promise.reject(new SourceError('logs_expired', 'gone'))
      : Promise.resolve(log);
  }
}
