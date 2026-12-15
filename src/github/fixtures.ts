/**
 * An {@link ActionsSource} that reads recorded runs from disk, so the server can be tried
 * without a GitHub token and tests run offline.
 *
 * Layout: `<dir>/repos/<owner>/<repo>/runs.json` and `<dir>/repos/<owner>/<repo>/logs/<jobId>.log`.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import {
  SourceError,
  type ActionsSource,
  type Job,
  type ListRunsOptions,
  type RepoRef,
  type WorkflowRun,
} from './types.js';

const StepSchema = z.object({
  number: z.number(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
});

const JobSchema = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  steps: z.array(StepSchema),
});

const RunSchema = z.object({
  id: z.number(),
  name: z.string(),
  workflowId: z.number(),
  workflowFile: z.string(),
  displayTitle: z.string(),
  headBranch: z.string().nullable(),
  headSha: z.string(),
  event: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Jobs for each attempt, oldest first. The run's status comes from the last one. */
  attempts: z.array(z.array(JobSchema)).min(1),
});

const FileSchema = z.object({ runs: z.array(RunSchema) });

type FixtureRun = z.infer<typeof RunSchema>;

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

function conclusionOf(jobs: z.infer<typeof JobSchema>[]): string {
  if (jobs.some((j) => j.conclusion === 'failure')) return 'failure';
  if (jobs.some((j) => j.conclusion === 'timed_out')) return 'failure';
  if (jobs.some((j) => j.conclusion === 'cancelled')) return 'cancelled';
  return 'success';
}

export class FixtureSource implements ActionsSource {
  constructor(private readonly dir: string) {}

  private repoDir(repo: RepoRef): string {
    if (
      !SAFE_NAME.test(repo.owner) ||
      !SAFE_NAME.test(repo.repo) ||
      repo.owner.startsWith('.') ||
      repo.repo.startsWith('.')
    ) {
      throw new SourceError('not_found', 'No recorded runs for that repository.');
    }
    return path.join(this.dir, 'repos', repo.owner, repo.repo);
  }

  private async load(repo: RepoRef): Promise<FixtureRun[]> {
    let text: string;
    try {
      text = await readFile(path.join(this.repoDir(repo), 'runs.json'), 'utf8');
    } catch {
      throw new SourceError(
        'not_found',
        `No recorded runs for ${repo.owner}/${repo.repo}. The demo data has acme/shop-api.`,
      );
    }
    const parsed = FileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      throw new SourceError(
        'bad_response',
        'The recorded runs file is not in the expected format.',
      );
    }
    return parsed.data.runs;
  }

  private toRun(repo: RepoRef, run: FixtureRun): WorkflowRun {
    const attempt = run.attempts.length;
    const jobs = run.attempts[attempt - 1] ?? [];
    return {
      id: run.id,
      name: run.name,
      workflowId: run.workflowId,
      displayTitle: run.displayTitle,
      headBranch: run.headBranch,
      headSha: run.headSha,
      event: run.event,
      status: 'completed',
      conclusion: conclusionOf(jobs),
      runAttempt: attempt,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      htmlUrl: `https://github.com/${repo.owner}/${repo.repo}/actions/runs/${String(run.id)}`,
    };
  }

  async listRuns(repo: RepoRef, options: ListRunsOptions): Promise<WorkflowRun[]> {
    const runs = await this.load(repo);
    return runs
      .filter((r) => !options.branch || r.headBranch === options.branch)
      .filter(
        (r) =>
          !options.workflow ||
          r.workflowFile === options.workflow ||
          String(r.workflowId) === options.workflow,
      )
      .map((r) => this.toRun(repo, r))
      .filter((r) => {
        if (!options.status || options.status === 'completed') return true;
        return r.conclusion === options.status;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, options.perPage);
  }

  async getRun(repo: RepoRef, runId: number): Promise<WorkflowRun> {
    const run = (await this.load(repo)).find((r) => r.id === runId);
    if (!run)
      throw new SourceError('not_found', `No run ${String(runId)} in ${repo.owner}/${repo.repo}.`);
    return this.toRun(repo, run);
  }

  async listJobs(repo: RepoRef, runId: number, attempt?: number): Promise<Job[]> {
    const run = (await this.load(repo)).find((r) => r.id === runId);
    if (!run)
      throw new SourceError('not_found', `No run ${String(runId)} in ${repo.owner}/${repo.repo}.`);
    const number = attempt ?? run.attempts.length;
    const jobs = run.attempts[number - 1];
    if (!jobs)
      throw new SourceError('not_found', `Run ${String(runId)} has no attempt ${String(number)}.`);
    return jobs.map((j) => ({
      ...j,
      runId,
      runAttempt: number,
      htmlUrl: `https://github.com/${repo.owner}/${repo.repo}/actions/runs/${String(runId)}/job/${String(j.id)}`,
    }));
  }

  async getJobLog(repo: RepoRef, jobId: number): Promise<string> {
    try {
      return await readFile(path.join(this.repoDir(repo), 'logs', `${String(jobId)}.log`), 'utf8');
    } catch {
      throw new SourceError('logs_expired', `No recorded log for job ${String(jobId)}.`);
    }
  }
}
