/**
 * The analysis behind each MCP tool, kept free of MCP types so it can be tested directly.
 */
import { diagnoseLog } from './logs/diagnose.js';
import { normalizeLog } from './logs/normalize.js';
import type { FailureCategory, LogDiagnosis } from './logs/types.js';
import { redactLine, redactLines } from './redact.js';
import {
  SourceError,
  type ActionsSource,
  type Job,
  type RepoRef,
  type WorkflowRun,
} from './github/types.js';

export const MAX_DIAGNOSED_JOBS = 10;

export interface RunSummary {
  id: number;
  workflow: string;
  title: string;
  branch: string | null;
  sha: string;
  event: string;
  status: string;
  conclusion: string | null;
  attempt: number;
  createdAt: string;
  url: string;
}

function summarizeRun(run: WorkflowRun): RunSummary {
  return {
    id: run.id,
    workflow: run.name,
    title: redactLine(run.displayTitle),
    branch: run.headBranch,
    sha: run.headSha,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    attempt: run.runAttempt,
    createdAt: run.createdAt,
    url: run.htmlUrl,
  };
}

export interface ListFailedRunsInput {
  branch?: string | undefined;
  workflow?: string | undefined;
  limit: number;
}

export async function listFailedRuns(
  source: ActionsSource,
  repo: RepoRef,
  input: ListFailedRunsInput,
): Promise<{ runs: RunSummary[] }> {
  const runs = await source.listRuns(repo, {
    branch: input.branch,
    workflow: input.workflow,
    status: 'failure',
    perPage: input.limit,
  });
  return { runs: runs.slice(0, input.limit).map(summarizeRun) };
}

export interface FailedJobReport {
  jobId: number;
  name: string;
  conclusion: string | null;
  url: string;
  failedStep: string | null;
  diagnosis: LogDiagnosis | null;
  /** Why there is no diagnosis, when the log could not be read. */
  logError: string | null;
  /** Name of an earlier job in this run with the same failure, for matrix builds. */
  sameFailureAs: string | null;
}

export interface RunDiagnosis {
  run: RunSummary;
  summary: string;
  failedJobs: FailedJobReport[];
  jobCounts: {
    total: number;
    failed: number;
    passed: number;
    cancelled: number;
    skipped: number;
    other: number;
  };
  notDiagnosed: number;
}

function isFailed(job: Job): boolean {
  return (
    job.conclusion === 'failure' ||
    job.conclusion === 'timed_out' ||
    job.conclusion === 'startup_failure'
  );
}

function failedStepOf(job: Job): string | null {
  const step = job.steps.find((s) => s.conclusion === 'failure' || s.conclusion === 'timed_out');
  return step ? redactLine(step.name) : null;
}

function fingerprint(d: LogDiagnosis): string {
  return JSON.stringify([d.category, d.tool, d.failingTests, d.errorLines.map((l) => l.text)]);
}

export async function diagnoseRun(
  source: ActionsSource,
  repo: RepoRef,
  runId: number,
  attempt?: number,
): Promise<RunDiagnosis> {
  const run = await source.getRun(repo, runId);
  const jobs = await source.listJobs(repo, runId, attempt);
  const counts = { total: jobs.length, failed: 0, passed: 0, cancelled: 0, skipped: 0, other: 0 };
  for (const job of jobs) {
    if (isFailed(job)) counts.failed++;
    else if (job.conclusion === 'success') counts.passed++;
    else if (job.conclusion === 'cancelled') counts.cancelled++;
    else if (job.conclusion === 'skipped') counts.skipped++;
    else counts.other++;
  }

  let targets = jobs.filter(isFailed);
  // A run that only shows cancelled jobs still deserves an answer.
  if (targets.length === 0) targets = jobs.filter((j) => j.conclusion === 'cancelled');
  const diagnosed = targets.slice(0, MAX_DIAGNOSED_JOBS);

  const seen = new Map<string, string>();
  const failedJobs: FailedJobReport[] = [];
  for (const job of diagnosed) {
    let diagnosis: LogDiagnosis | null = null;
    let logError: string | null = null;
    try {
      diagnosis = diagnoseLog(await source.getJobLog(repo, job.id));
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      logError = error.message;
    }
    let sameFailureAs: string | null = null;
    if (diagnosis) {
      const key = fingerprint(diagnosis);
      sameFailureAs = seen.get(key) ?? null;
      if (sameFailureAs === null) seen.set(key, job.name);
    }
    failedJobs.push({
      jobId: job.id,
      name: redactLine(job.name),
      conclusion: job.conclusion,
      url: job.htmlUrl,
      failedStep: failedStepOf(job),
      diagnosis,
      logError,
      sameFailureAs,
    });
  }

  const effectiveAttempt = attempt ?? run.runAttempt;
  const summary = buildRunSummary(run, counts, failedJobs, effectiveAttempt);
  return {
    run: { ...summarizeRun(run), attempt: effectiveAttempt },
    summary,
    failedJobs,
    jobCounts: counts,
    notDiagnosed: targets.length - diagnosed.length,
  };
}

function buildRunSummary(
  run: WorkflowRun,
  counts: RunDiagnosis['jobCounts'],
  failed: FailedJobReport[],
  attempt: number,
): string {
  if (run.status !== 'completed') {
    return `Run ${String(run.id)} is still ${run.status}; ${String(counts.failed)} of ${String(counts.total)} jobs have failed so far.`;
  }
  if (failed.length === 0) {
    return counts.total === 0
      ? `Run ${String(run.id)} has no jobs for attempt ${String(attempt)}.`
      : `Run ${String(run.id)} (attempt ${String(attempt)}) has no failed jobs; it concluded "${run.conclusion ?? 'unknown'}".`;
  }
  const parts: string[] = [];
  for (const job of failed) {
    if (job.sameFailureAs) continue;
    const what =
      job.diagnosis?.summary ?? `the log could not be read (${job.logError ?? 'unknown error'})`;
    parts.push(`${job.name}: ${what}`);
  }
  const head =
    counts.failed > 0
      ? `${String(counts.failed)} of ${String(counts.total)} jobs failed.`
      : `${String(counts.cancelled)} of ${String(counts.total)} jobs were cancelled.`;
  const repeats = failed.filter((j) => j.sameFailureAs).length;
  const tail =
    repeats > 0
      ? ` ${String(repeats)} more job${repeats === 1 ? '' : 's'} failed the same way.`
      : '';
  return `${head} ${parts.join(' ')}${tail}`;
}

// ---------------------------------------------------------------------------------------
// Flaky tests
// ---------------------------------------------------------------------------------------

export type FlakyEvidenceKind = 'passed_on_rerun' | 'same_commit_passed';

export interface FlakyEvidence {
  kind: FlakyEvidenceKind;
  runId: number;
  attempt: number;
  jobName: string;
  sha: string;
  url: string;
}

export interface FlakyTest {
  test: string;
  tool: string | null;
  occurrences: number;
  evidence: FlakyEvidence[];
}

export interface FlakyJob {
  jobName: string;
  category: FailureCategory | null;
  summary: string | null;
  occurrences: number;
  evidence: FlakyEvidence[];
}

export interface FlakyReport {
  runsScanned: number;
  logsRead: number;
  flakyTests: FlakyTest[];
  /** Jobs that failed and then passed without a test name to blame (network, timeouts...). */
  flakyJobs: FlakyJob[];
  limitReached: boolean;
  method: string;
}

export interface FindFlakyInput {
  branch?: string | undefined;
  workflow?: string | undefined;
  lookbackRuns: number;
  maxLogs: number;
}

const FLAKY_METHOD =
  'A test or job counts as flaky only with direct evidence: it failed and then passed when the same run was re-run, or it failed on a commit that passed in another run of the same workflow.';

interface Candidate {
  run: WorkflowRun;
  attempt: number;
  job: Job;
  kind: FlakyEvidenceKind;
}

export async function findFlakyTests(
  source: ActionsSource,
  repo: RepoRef,
  input: FindFlakyInput,
): Promise<FlakyReport> {
  const runs = await source.listRuns(repo, {
    branch: input.branch,
    workflow: input.workflow,
    status: 'completed',
    perPage: input.lookbackRuns,
  });
  const candidates: Candidate[] = [];
  const jobCallBudget = { left: input.maxLogs * 3 + 10 };
  const listJobs = async (runId: number, attempt: number): Promise<Job[] | null> => {
    if (jobCallBudget.left <= 0) return null;
    jobCallBudget.left--;
    try {
      return await source.listJobs(repo, runId, attempt);
    } catch (error) {
      if (error instanceof SourceError && error.code === 'not_found') return [];
      throw error;
    }
  };

  // Evidence 1: a job failed in one attempt and passed in a later attempt of the same run.
  for (const run of runs) {
    if (run.runAttempt < 2) continue;
    const latest = await listJobs(run.id, run.runAttempt);
    if (!latest) break;
    const passedLater = new Set(
      latest.filter((j) => j.conclusion === 'success').map((j) => j.name),
    );
    for (let attempt = run.runAttempt - 1; attempt >= 1; attempt--) {
      const earlier = await listJobs(run.id, attempt);
      if (!earlier) break;
      for (const job of earlier) {
        if (isFailed(job) && passedLater.has(job.name)) {
          candidates.push({ run, attempt, job, kind: 'passed_on_rerun' });
        }
      }
    }
  }

  // Evidence 2: the same commit failed in one run and passed in another run of the workflow.
  const bySha = new Map<string, WorkflowRun[]>();
  for (const run of runs) {
    const key = `${String(run.workflowId)}:${run.headSha}`;
    bySha.set(key, [...(bySha.get(key) ?? []), run]);
  }
  for (const group of bySha.values()) {
    if (!group.some((r) => r.conclusion === 'success')) continue;
    for (const run of group.filter((r) => r.conclusion === 'failure')) {
      const jobs = await listJobs(run.id, run.runAttempt);
      if (!jobs) break;
      for (const job of jobs.filter(isFailed)) {
        candidates.push({ run, attempt: run.runAttempt, job, kind: 'same_commit_passed' });
      }
    }
  }

  const tests = new Map<string, FlakyTest>();
  const jobsByName = new Map<string, FlakyJob>();
  let logsRead = 0;
  let limitReached = jobCallBudget.left <= 0;
  const seenJobs = new Set<number>();
  for (const candidate of candidates) {
    if (seenJobs.has(candidate.job.id)) continue;
    seenJobs.add(candidate.job.id);
    if (logsRead >= input.maxLogs) {
      limitReached = true;
      break;
    }
    const evidence: FlakyEvidence = {
      kind: candidate.kind,
      runId: candidate.run.id,
      attempt: candidate.attempt,
      jobName: redactLine(candidate.job.name),
      sha: candidate.run.headSha,
      url: candidate.job.htmlUrl,
    };
    let diagnosis: LogDiagnosis | null = null;
    try {
      diagnosis = diagnoseLog(await source.getJobLog(repo, candidate.job.id));
      logsRead++;
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
    }
    if (diagnosis && diagnosis.failingTests.length > 0) {
      for (const name of diagnosis.failingTests) {
        const entry = tests.get(name) ?? {
          test: name,
          tool: diagnosis.tool,
          occurrences: 0,
          evidence: [],
        };
        entry.occurrences++;
        entry.evidence.push(evidence);
        tests.set(name, entry);
      }
    } else {
      const entry = jobsByName.get(evidence.jobName) ?? {
        jobName: evidence.jobName,
        category: diagnosis?.category ?? null,
        summary: diagnosis?.summary ?? null,
        occurrences: 0,
        evidence: [],
      };
      entry.occurrences++;
      entry.evidence.push(evidence);
      jobsByName.set(evidence.jobName, entry);
    }
  }

  const byCount = <T extends { occurrences: number }>(a: T, b: T): number =>
    b.occurrences - a.occurrences;
  return {
    runsScanned: runs.length,
    logsRead,
    flakyTests: [...tests.values()].sort(byCount),
    flakyJobs: [...jobsByName.values()].sort(byCount),
    limitReached,
    method: FLAKY_METHOD,
  };
}

// ---------------------------------------------------------------------------------------
// Reading a log
// ---------------------------------------------------------------------------------------

export interface JobLogInput {
  startLine?: number | undefined;
  lineCount: number;
  grep?: string | undefined;
}

export interface JobLogPage {
  jobId: number;
  totalLines: number;
  /** 1-based, inclusive. Zero when nothing matched. */
  startLine: number;
  endLine: number;
  lines: { line: number; text: string }[];
  /** For grep: how many lines matched in total. */
  matches: number | null;
  more: boolean;
}

const MAX_LINE_CHARS = 1000;

function clipLine(text: string): string {
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)} …[cut]` : text;
}

export async function readJobLog(
  source: ActionsSource,
  repo: RepoRef,
  jobId: number,
  input: JobLogInput,
): Promise<JobLogPage> {
  // Redact before searching, so grep cannot be used to probe for a secret.
  const lines = redactLines(normalizeLog(await source.getJobLog(repo, jobId)).lines);
  const total = lines.length;
  if (input.grep !== undefined && input.grep !== '') {
    const needle = input.grep.toLowerCase();
    const from = Math.max(1, input.startLine ?? 1);
    const hits: { line: number; text: string }[] = [];
    let matches = 0;
    for (let i = from - 1; i < total; i++) {
      const text = lines[i] ?? '';
      if (!text.toLowerCase().includes(needle)) continue;
      matches++;
      if (hits.length < input.lineCount) hits.push({ line: i + 1, text: clipLine(text) });
    }
    return {
      jobId,
      totalLines: total,
      startLine: hits[0]?.line ?? 0,
      endLine: hits[hits.length - 1]?.line ?? 0,
      lines: hits,
      matches,
      more: matches > hits.length,
    };
  }
  // Without a start line, show the end of the log, where failures usually are.
  const start = input.startLine ?? Math.max(1, total - input.lineCount + 1);
  const first = Math.min(Math.max(1, start), Math.max(1, total));
  const last = Math.min(total, first + input.lineCount - 1);
  const page = [];
  for (let n = first; n <= last; n++) page.push({ line: n, text: clipLine(lines[n - 1] ?? '') });
  return {
    jobId,
    totalLines: total,
    startLine: page.length > 0 ? first : 0,
    endLine: page.length > 0 ? last : 0,
    lines: page,
    matches: null,
    more: last < total,
  };
}
