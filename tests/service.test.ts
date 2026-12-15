import { describe, expect, it } from 'vitest';
import { FixtureSource } from '../src/github/fixtures.js';
import {
  diagnoseRun,
  findFlakyTests,
  listFailedRuns,
  MAX_DIAGNOSED_JOBS,
  readJobLog,
} from '../src/service.js';
import { DEMO, DEMO_REPO, FAKE, job, makeLog, MemorySource } from './helpers.js';

const demo = new FixtureSource(DEMO);
const pytestFail = (test: string, reason = 'assert 1 == 2'): string =>
  makeLog('pytest', [`FAILED ${test} - ${reason}`, '==== 1 failed, 9 passed in 1.0s ====']);

describe('listFailedRuns', () => {
  it('returns failed runs with their links', async () => {
    const { runs } = await listFailedRuns(demo, DEMO_REPO, { limit: 2 });
    expect(runs.map((r) => r.id)).toEqual([9006, 9005]);
    expect(runs[0]?.url).toBe('https://github.com/acme/shop-api/actions/runs/9006');
  });
});

describe('diagnoseRun', () => {
  it('diagnoses every failed job in the demo run', async () => {
    const result = await diagnoseRun(demo, DEMO_REPO, 9006);
    expect(result.jobCounts).toMatchObject({ total: 4, failed: 3, passed: 1 });
    expect(result.failedJobs.map((j) => [j.name, j.diagnosis?.category, j.failedStep])).toEqual([
      ['lint', 'lint', 'Run ruff check .'],
      ['typecheck', 'type_error', 'Run mypy src'],
      ['test', 'test_failure', 'Run pytest -q'],
    ]);
    expect(result.summary).toMatch(/^3 of 4 jobs failed\./);
  });

  it('diagnoses an earlier attempt when asked', async () => {
    const latest = await diagnoseRun(demo, DEMO_REPO, 9007);
    expect(latest.failedJobs).toEqual([]);
    expect(latest.summary).toContain('has no failed jobs');
    const first = await diagnoseRun(demo, DEMO_REPO, 9007, 1);
    expect(first.run.attempt).toBe(1);
    expect(first.failedJobs.map((j) => j.name)).toEqual(['test', 'web-build']);
  });

  it('groups matrix jobs that failed the same way', async () => {
    const source = new MemorySource().addRun({ id: 1, conclusion: 'failure' }, [
      [
        job({ id: 1, name: 'test (3.11)', conclusion: 'failure' }),
        job({ id: 2, name: 'test (3.12)', conclusion: 'failure' }),
        job({ id: 3, name: 'test (3.13)', conclusion: 'failure' }),
      ],
    ]);
    for (const id of [1, 2, 3]) source.logs.set(id, pytestFail('tests/test_a.py::test_x'));
    const result = await diagnoseRun(source, DEMO_REPO, 1);
    expect(result.failedJobs.map((j) => j.sameFailureAs)).toEqual([
      null,
      'test (3.11)',
      'test (3.11)',
    ]);
    expect(result.summary).toContain('2 more jobs failed the same way');
  });

  it('reports a log that could not be read instead of failing', async () => {
    const source = new MemorySource().addRun({ id: 1, conclusion: 'failure' }, [
      [job({ id: 99, name: 'build', conclusion: 'failure' })],
    ]);
    const result = await diagnoseRun(source, DEMO_REPO, 1);
    expect(result.failedJobs[0]).toMatchObject({ diagnosis: null, logError: 'gone' });
    expect(result.summary).toContain('could not be read');
  });

  it('limits how many logs it reads', async () => {
    const jobs = Array.from({ length: MAX_DIAGNOSED_JOBS + 3 }, (_, i) =>
      job({ id: 100 + i, name: `shard ${String(i)}`, conclusion: 'failure' }),
    );
    const source = new MemorySource().addRun({ id: 1, conclusion: 'failure' }, [jobs]);
    const result = await diagnoseRun(source, DEMO_REPO, 1);
    expect(result.failedJobs).toHaveLength(MAX_DIAGNOSED_JOBS);
    expect(result.notDiagnosed).toBe(3);
    expect(source.calls.getJobLog).toBe(MAX_DIAGNOSED_JOBS);
  });

  it('explains cancelled and unfinished runs', async () => {
    const source = new MemorySource()
      .addRun({ id: 1, conclusion: 'cancelled' }, [
        [job({ id: 5, name: 'deploy', conclusion: 'cancelled' })],
      ])
      .addRun({ id: 2, status: 'in_progress', conclusion: null }, [
        [job({ name: 'test', status: 'in_progress', conclusion: null })],
      ]);
    source.logs.set(
      5,
      makeLog('deploy', ['##[error]The operation was canceled.'], { exitCode: null }),
    );
    expect((await diagnoseRun(source, DEMO_REPO, 1)).summary).toMatch(
      /^1 of 1 jobs were cancelled/,
    );
    expect((await diagnoseRun(source, DEMO_REPO, 2)).summary).toContain('is still in_progress');
  });

  it('redacts secrets in job names and run titles', async () => {
    const source = new MemorySource().addRun(
      { id: 1, conclusion: 'failure', displayTitle: `leak ${FAKE.githubToken}` },
      [[job({ id: 7, name: `deploy ${FAKE.githubToken}`, conclusion: 'failure' })]],
    );
    source.logs.set(7, makeLog('deploy', ['error: boom']));
    expect(JSON.stringify(await diagnoseRun(source, DEMO_REPO, 1))).not.toContain('Ab3Ab3');
  });
});

describe('findFlakyTests', () => {
  it('finds the flaky test and the flaky job in the demo data, with evidence', async () => {
    const report = await findFlakyTests(demo, DEMO_REPO, { lookbackRuns: 30, maxLogs: 20 });
    expect(report.flakyTests).toHaveLength(1);
    const test = report.flakyTests[0];
    expect(test?.test).toBe('tests/test_payments.py::test_refund_calls_gateway');
    expect(test?.evidence.map((e) => [e.kind, e.runId]).sort()).toEqual([
      ['passed_on_rerun', 9007],
      ['same_commit_passed', 9003],
    ]);
    expect(report.flakyJobs.map((j) => j.jobName)).toEqual(['web-build']);
    expect(report.limitReached).toBe(false);
  });

  it('does not call a test flaky just because it failed often', async () => {
    const source = new MemorySource();
    for (let id = 1; id <= 5; id++) {
      source.addRun({ id, conclusion: 'failure', headSha: `sha${String(id)}` }, [
        [job({ id: 100 + id, name: 'test', conclusion: 'failure' })],
      ]);
      source.logs.set(100 + id, pytestFail('tests/test_a.py::test_x'));
    }
    const report = await findFlakyTests(source, DEMO_REPO, { lookbackRuns: 10, maxLogs: 10 });
    expect(report.flakyTests).toEqual([]);
    expect(report.flakyJobs).toEqual([]);
  });

  it('only compares runs of the same workflow on the same commit', async () => {
    const source = new MemorySource()
      .addRun({ id: 1, conclusion: 'failure', headSha: 'same', workflowId: 1 }, [
        [job({ id: 11, name: 'test', conclusion: 'failure' })],
      ])
      .addRun({ id: 2, conclusion: 'success', headSha: 'same', workflowId: 2 }, [
        [job({ name: 'test' })],
      ]);
    source.logs.set(11, pytestFail('tests/test_a.py::test_x'));
    const report = await findFlakyTests(source, DEMO_REPO, { lookbackRuns: 10, maxLogs: 10 });
    expect(report.flakyTests).toEqual([]);
  });

  it('stops at the log limit and says so', async () => {
    const source = new MemorySource();
    for (let id = 1; id <= 4; id++) {
      source.addRun({ id, conclusion: 'success', headSha: `s${String(id)}` }, [
        [job({ id: 100 + id, name: 'test', conclusion: 'failure' })],
        [job({ name: 'test' })],
      ]);
      source.logs.set(100 + id, pytestFail(`tests/test_a.py::test_${String(id)}`));
    }
    const report = await findFlakyTests(source, DEMO_REPO, { lookbackRuns: 10, maxLogs: 2 });
    expect(report.logsRead).toBe(2);
    expect(report.limitReached).toBe(true);
    expect(report.flakyTests).toHaveLength(2);
  });
});

describe('readJobLog', () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${String(i + 1)}`);
  const source = new MemorySource();
  source.logs.set(1, `${lines.join('\n')}\n`);
  source.logs.set(2, `ok\nexport GITHUB_TOKEN=${FAKE.githubToken}\nalso ok\n`);

  it('shows the end of the log by default', async () => {
    const page = await readJobLog(source, DEMO_REPO, 1, { lineCount: 50 });
    expect(page).toMatchObject({ totalLines: 300, startLine: 251, endLine: 300, more: false });
  });

  it('pages from a start line', async () => {
    const page = await readJobLog(source, DEMO_REPO, 1, { startLine: 10, lineCount: 5 });
    expect(page.lines.map((l) => l.text)).toEqual([
      'line 10',
      'line 11',
      'line 12',
      'line 13',
      'line 14',
    ]);
    expect(page.more).toBe(true);
  });

  it('greps without regular expressions and counts all matches', async () => {
    const page = await readJobLog(source, DEMO_REPO, 1, { grep: 'LINE 1', lineCount: 3 });
    expect(page.lines.map((l) => l.line)).toEqual([1, 10, 11]);
    expect(page.matches).toBe(1 + 10 + 100);
    expect(page.more).toBe(true);
    const none = await readJobLog(source, DEMO_REPO, 1, { grep: '.*', lineCount: 3 });
    expect(none).toMatchObject({ matches: 0, startLine: 0, lines: [] });
  });

  it('redacts before searching, so a secret cannot be found by guessing it', async () => {
    const page = await readJobLog(source, DEMO_REPO, 2, {
      grep: FAKE.githubToken.slice(0, 12),
      lineCount: 10,
    });
    expect(page.matches).toBe(0);
    const all = await readJobLog(source, DEMO_REPO, 2, { lineCount: 10 });
    expect(JSON.stringify(all)).not.toContain('Ab3Ab3');
  });

  it('clips very long lines', async () => {
    source.logs.set(3, `${'y'.repeat(5000)}\n`);
    const page = await readJobLog(source, DEMO_REPO, 3, { lineCount: 1 });
    expect(page.lines[0]?.text.length).toBeLessThan(1100);
  });
});
