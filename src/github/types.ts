/** The parts of the GitHub Actions REST API that ci-doctor uses, in camelCase. */

export interface RepoRef {
  owner: string;
  repo: string;
}

export interface WorkflowRun {
  id: number;
  /** Workflow name, for example `CI`. */
  name: string;
  workflowId: number;
  /** The run's own title, usually the commit message or PR title. */
  displayTitle: string;
  headBranch: string | null;
  headSha: string;
  event: string;
  status: string;
  conclusion: string | null;
  runAttempt: number;
  createdAt: string;
  updatedAt: string;
  htmlUrl: string;
}

export interface JobStep {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface Job {
  id: number;
  runId: number;
  runAttempt: number;
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  htmlUrl: string;
  steps: JobStep[];
}

export interface ListRunsOptions {
  branch?: string | undefined;
  /** Workflow file name (`ci.yml`) or numeric id. */
  workflow?: string | undefined;
  /** A run status or conclusion GitHub accepts, for example `failure` or `completed`. */
  status?: string | undefined;
  perPage: number;
}

/** Where runs, jobs and logs come from: the GitHub API, or local fixtures for the demo. */
export interface ActionsSource {
  listRuns(repo: RepoRef, options: ListRunsOptions): Promise<WorkflowRun[]>;
  getRun(repo: RepoRef, runId: number): Promise<WorkflowRun>;
  /** Jobs of the latest attempt, or of one attempt when `attempt` is given. */
  listJobs(repo: RepoRef, runId: number, attempt?: number): Promise<Job[]>;
  getJobLog(repo: RepoRef, jobId: number): Promise<string>;
}

export type SourceErrorCode =
  | 'not_found'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'logs_expired'
  | 'upstream'
  | 'bad_response';

/** A failure talking to the source, with a message that is safe to show a user. */
export class SourceError extends Error {
  constructor(
    readonly code: SourceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SourceError';
  }
}
