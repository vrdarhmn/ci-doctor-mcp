/**
 * Detectors that recognise the output of common CI tools.
 *
 * Each detector looks at the whole normalized log and either returns a {@link Finding} or
 * `null`. `diagnose.ts` runs them in priority order and keeps the first finding, so a
 * detector only has to answer "does this log show my kind of failure?".
 *
 * Every pattern is anchored and line-bounded (no nested quantifiers), so a hostile log
 * cannot make matching slow.
 */
import type { FailureCategory, Finding } from './types.js';

const MAX_TESTS = 50;
const MAX_KEY_LINES = 12;

/** Docker BuildKit prefixes every line of a build step with `#12 3.456 `. */
const BUILDKIT_PREFIX = /^#\d+ \d+(?:\.\d+)? /;

/** The text a detector matches against: no BuildKit prefix and no `##[error]` marker. */
export function content(line: string): string {
  return line.replace(BUILDKIT_PREFIX, '').replace(/^##\[error\]/, '');
}

type Detector = (lines: readonly string[]) => Finding | null;

function uniq<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function finding(
  category: FailureCategory,
  tool: string | null,
  keyLines: number[],
  summary: string,
  extra: Partial<Pick<Finding, 'failingTests' | 'errorCount' | 'flakyReason'>> = {},
): Finding {
  return {
    category,
    tool,
    keyLines: uniq(keyLines)
      .sort((a, b) => a - b)
      .slice(0, MAX_KEY_LINES),
    failingTests: extra.failingTests ?? [],
    errorCount: extra.errorCount ?? null,
    summary,
    flakyReason: extra.flakyReason ?? null,
  };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function listPreview(items: string[], max = 3): string {
  const shown = items.slice(0, max).join(', ');
  return items.length > max ? `${shown} and ${items.length - max} more` : shown;
}

// ---------------------------------------------------------------------------------------
// Job-level problems: timeouts, the runner itself, memory
// ---------------------------------------------------------------------------------------

const JOB_TIMEOUT =
  /^##\[error\]The job running on runner .* has exceeded the maximum execution time of (\d+) minutes\./;
const STEP_TIMEOUT = /^##\[error\]The action '(.+)' has timed out after (\d+) minutes\./;

export const detectTimeout: Detector = (lines) => {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const job = JOB_TIMEOUT.exec(line);
    if (job) {
      return finding(
        'timeout',
        null,
        [i],
        `The job hit its ${job[1] ?? '?'}-minute time limit and was stopped.`,
        { flakyReason: 'Timeouts are often a slow runner or a hang; a re-run tells them apart.' },
      );
    }
    const step = STEP_TIMEOUT.exec(line);
    if (step) {
      return finding(
        'timeout',
        null,
        [i],
        `The step "${step[1] ?? '?'}" hit its ${step[2] ?? '?'}-minute time limit and was stopped.`,
        { flakyReason: 'Timeouts are often a slow runner or a hang; a re-run tells them apart.' },
      );
    }
  }
  return null;
};

const RUNNER_PROBLEMS: { pattern: RegExp; summary: string; flaky: boolean }[] = [
  {
    pattern: /The runner has received a shutdown signal/i,
    summary: 'The runner shut down while the job was running.',
    flaky: true,
  },
  {
    pattern: /lost communication with the server/i,
    summary: 'The runner lost its connection to GitHub during the job.',
    flaky: true,
  },
  {
    pattern: /The hosted runner encountered an error/i,
    summary: 'The GitHub-hosted runner itself failed.',
    flaky: true,
  },
  {
    pattern: /(?:Unable to download actions|Failed to download action)/i,
    summary: 'The runner could not download an action used by the workflow.',
    flaky: true,
  },
  {
    pattern: /No space left on device/i,
    summary: 'The runner ran out of disk space.',
    flaky: false,
  },
];

export const detectRunnerProblem: Detector = (lines) => {
  for (const problem of RUNNER_PROBLEMS) {
    const index = lines.findIndex((line) => problem.pattern.test(line));
    if (index !== -1) {
      return finding('infrastructure', null, [index], problem.summary, {
        flakyReason: problem.flaky ? 'This is a runner problem, not a code problem.' : null,
      });
    }
  }
  return null;
};

const OOM_PATTERNS: { pattern: RegExp; tool: string | null }[] = [
  { pattern: /JavaScript heap out of memory/, tool: 'node' },
  { pattern: /java\.lang\.OutOfMemoryError/, tool: 'jvm' },
  { pattern: /^MemoryError\b/, tool: 'python' },
  { pattern: /fatal error: runtime: out of memory/, tool: 'go' },
  { pattern: /memory allocation of \d+ bytes failed/, tool: 'rust' },
  { pattern: /Out of memory: Killed process|Cannot allocate memory/, tool: null },
];
const EXIT_137 = /^##\[error\]Process completed with exit code 137\./;

export const detectOutOfMemory: Detector = (lines) => {
  for (const { pattern, tool } of OOM_PATTERNS) {
    const index = lines.findIndex((line) => pattern.test(content(line)));
    if (index !== -1) {
      return finding('out_of_memory', tool, [index], 'The build ran out of memory.');
    }
  }
  const exit = lines.findIndex((line) => EXIT_137.test(line));
  if (exit !== -1) {
    const killed = lines.findIndex((line) => content(line).trim() === 'Killed');
    const keys = killed === -1 ? [exit] : [killed, exit];
    return finding(
      'out_of_memory',
      null,
      keys,
      'The process was killed (exit code 137), which on a runner almost always means it ran out of memory.',
    );
  }
  return null;
};

// ---------------------------------------------------------------------------------------
// Test runners
// ---------------------------------------------------------------------------------------

interface TestScan {
  tool: string;
  tests: string[];
  keys: number[];
  count: number | null;
}

function scanPytest(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  let count: number | null = null;
  let assertionLines = 0;
  const SHORT = /^(FAILED|ERROR) (\S+\.py(?:::\S+)?)(?:\s+-\s.*)?$/;
  const VERBOSE = /^(\S+\.py::\S+) (?:FAILED|ERROR)\b/;
  const SUMMARY = /^=+ (.*?\b(\d+) (?:failed|errors?)\b.*) in [\d.]+s\b.*=+$/;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const short = SHORT.exec(line);
    if (short?.[2] !== undefined) {
      tests.push(short[2]);
      keys.push(i);
      continue;
    }
    const verbose = VERBOSE.exec(line);
    if (verbose?.[1] !== undefined) {
      tests.push(verbose[1]);
      continue;
    }
    const summary = SUMMARY.exec(line);
    if (summary) {
      keys.push(i);
      const failed = /\b(\d+) failed\b/.exec(line);
      const errors = /\b(\d+) errors?\b/.exec(line);
      count = Number(failed?.[1] ?? 0) + Number(errors?.[1] ?? 0);
      continue;
    }
    if (/^E\s{2,}\S/.test(line) && assertionLines < 4) {
      keys.push(i);
      assertionLines++;
    }
  }
  if (tests.length === 0 && count === null) return null;
  return { tool: 'pytest', tests, keys, count };
}

function scanJestVitest(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  let count: number | null = null;
  let isVitest = false;
  const VITEST_FAIL = /^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)\s+>\s+(.+?)\s*$/;
  const VITEST_FILE_FAIL = /^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)\s+\[\s*\S+\s*\]\s*$/;
  const JEST_FILE_FAIL = /^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)(?:\s+\([\d.]+ ?m?s\))?\s*$/;
  const JEST_TEST = /^\s*● (.+ › .+)$/;
  const JEST_SUMMARY = /^Tests:\s+(\d+) failed\b/;
  const VITEST_SUMMARY = /^\s*Tests\s+(\d+) failed\b/;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const vitest = VITEST_FAIL.exec(line);
    if (vitest?.[1] !== undefined && vitest[2] !== undefined) {
      isVitest = true;
      tests.push(`${vitest[1]} > ${vitest[2]}`);
      keys.push(i);
      continue;
    }
    const vitestFile = VITEST_FILE_FAIL.exec(line);
    if (vitestFile?.[1] !== undefined) {
      isVitest = true;
      tests.push(vitestFile[1]);
      keys.push(i);
      continue;
    }
    const jestFile = JEST_FILE_FAIL.exec(line);
    if (jestFile) {
      keys.push(i);
      continue;
    }
    const jestTest = JEST_TEST.exec(line);
    if (jestTest?.[1] !== undefined) {
      tests.push(jestTest[1].trim());
      keys.push(i);
      continue;
    }
    const jestSummary = JEST_SUMMARY.exec(line);
    if (jestSummary) {
      count = Number(jestSummary[1]);
      keys.push(i);
      continue;
    }
    const vitestSummary = VITEST_SUMMARY.exec(line);
    if (vitestSummary) {
      isVitest = true;
      count = Number(vitestSummary[1]);
      keys.push(i);
    }
  }
  if (tests.length === 0 && count === null) return null;
  return { tool: isVitest ? 'vitest' : 'jest', tests, keys, count };
}

function scanGo(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  const TEST = /^\s*--- FAIL: (\S+) \(/;
  const PACKAGE = /^FAIL\s+(\S+)\s+\d+(?:\.\d+)?s$/;
  const TIMEOUT_PANIC = /^panic: test timed out after \S+$/;
  const RUNNING = /^\s+(Test\S*) \([^)]*\)$/;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    if (TIMEOUT_PANIC.test(line)) {
      // The tests still running when the alarm fired are listed right after the panic.
      keys.push(i);
      for (let j = i + 1; j < Math.min(lines.length, i + 20); j++) {
        const running = RUNNING.exec(content(lines[j] ?? ''));
        if (running?.[1] !== undefined) tests.push(running[1]);
        else if (content(lines[j] ?? '').trim() === '') break;
      }
      continue;
    }
    const test = TEST.exec(line);
    if (test?.[1] !== undefined) {
      tests.push(test[1]);
      keys.push(i);
      continue;
    }
    if (PACKAGE.test(line)) keys.push(i);
  }
  if (tests.length === 0) return null;
  // A failing subtest also fails its parent; keep only the most specific names.
  const specific = tests.filter((t) => !tests.some((o) => o !== t && o.startsWith(`${t}/`)));
  return { tool: 'go test', tests: specific, keys, count: specific.length };
}

function scanCargo(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  const TEST = /^test (\S+) \.\.\. FAILED$/;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const test = TEST.exec(line);
    if (test?.[1] !== undefined) {
      tests.push(test[1]);
      keys.push(i);
    } else if (/^test result: FAILED\./.test(line)) {
      keys.push(i);
    }
  }
  if (tests.length === 0) return null;
  return { tool: 'cargo test', tests, keys, count: tests.length };
}

function scanJvm(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  let tool: string | null = null;
  const GRADLE = /^([A-Za-z_][\w.$]*) > (.+) FAILED$/;
  const SUREFIRE_JUNIT5 =
    /^\[ERROR\] ([\w.$]+)\.([\w$]+)\s+--\s+Time elapsed:.*<<< (?:FAILURE|ERROR)!$/;
  const SUREFIRE_JUNIT4 =
    /^\[ERROR\] ([\w$]+)\(([\w.$]+)\)\s+Time elapsed:.*<<< (?:FAILURE|ERROR)!$/;
  const MAVEN_COUNTS = /^\[ERROR\] Tests run: \d+, Failures: (\d+), Errors: (\d+)/;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const gradle = GRADLE.exec(line);
    if (gradle?.[1] !== undefined && gradle[2] !== undefined) {
      tool = 'gradle';
      tests.push(`${gradle[1]} > ${gradle[2]}`);
      keys.push(i);
      continue;
    }
    const junit5 = SUREFIRE_JUNIT5.exec(line);
    if (junit5?.[1] !== undefined && junit5[2] !== undefined) {
      tool = 'maven';
      tests.push(`${junit5[1]}#${junit5[2]}`);
      keys.push(i);
      continue;
    }
    const junit4 = SUREFIRE_JUNIT4.exec(line);
    if (junit4?.[1] !== undefined && junit4[2] !== undefined) {
      tool = 'maven';
      tests.push(`${junit4[2]}#${junit4[1]}`);
      keys.push(i);
      continue;
    }
    const counts = MAVEN_COUNTS.exec(line);
    if (counts && (Number(counts[1]) > 0 || Number(counts[2]) > 0)) {
      tool ??= 'maven';
      keys.push(i);
    }
  }
  if (tests.length === 0 || tool === null) return null;
  return { tool, tests, keys, count: tests.length };
}

function scanDotnet(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  const TEST = /^\s*Failed ([\w.$`<>,]+(?:\([^)]*\))?) \[[^\]]+\]$/;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const test = TEST.exec(line);
    if (test?.[1] !== undefined) {
      tests.push(test[1]);
      keys.push(i);
    } else if (/^Failed!\s+-\s+Failed:\s+\d+/.test(line.trim())) {
      keys.push(i);
    }
  }
  if (tests.length === 0) return null;
  return { tool: 'dotnet test', tests, keys, count: tests.length };
}

function scanRspec(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  const TEST = /^rspec (\.\/\S+:\d+) # (.+)$/;
  const FAILURE_ERROR = /^\s+Failure\/Error: /;
  for (let i = 0; i < lines.length; i++) {
    if (FAILURE_ERROR.test(content(lines[i] ?? ''))) {
      // The expectation and the expected/got lines that follow it.
      keys.push(i);
      let shown = 0;
      for (let j = i + 1; j < Math.min(lines.length, i + 8) && shown < 3; j++) {
        const next = content(lines[j] ?? '').trim();
        if (/^\d+\) /.test(next) || next.startsWith('#')) break;
        if (next !== '') {
          keys.push(j);
          shown++;
        }
      }
      continue;
    }
    const test = TEST.exec(content(lines[i] ?? ''));
    if (test?.[1] !== undefined) {
      tests.push(test[1]);
      keys.push(i);
    }
  }
  if (tests.length === 0) return null;
  return { tool: 'rspec', tests, keys, count: tests.length };
}

function scanNodeTest(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  let count: number | null = null;
  const FAILED = /^✖ (.+?) \([\d.]+m?s\)$/;
  const TAP_FAILED = /^\s*not ok \d+ - (.+?)(?: # .*)?$/;
  const FAIL_COUNT = /^(?:ℹ|#) fail (\d+)$/;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const failed = FAILED.exec(line) ?? TAP_FAILED.exec(line);
    if (failed?.[1] !== undefined) {
      tests.push(failed[1].trim());
      keys.push(i);
      continue;
    }
    const total = FAIL_COUNT.exec(line);
    if (total) {
      count = Number(total[1]);
      if (count > 0) keys.push(i);
    }
  }
  if (tests.length === 0) return null;
  return { tool: 'node:test', tests, keys, count };
}

function scanPlaywright(lines: readonly string[]): TestScan | null {
  const tests: string[] = [];
  const keys: number[] = [];
  let count: number | null = null;
  // `  1) [chromium] › tests/checkout.spec.ts:12:5 › checkout › pays with card ────`
  const HEADER = /^\s+\d+\) (\[[^\]]+\] › .+?)\s*─*$/;
  const LISTED = /^\s+(\[[^\]]+\] › .+?)\s*─*$/;
  const SUMMARY = /^\s+(\d+) failed$/;
  let inSummary = false;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const header = HEADER.exec(line);
    if (header?.[1] !== undefined) {
      tests.push(header[1]);
      keys.push(i);
      continue;
    }
    const summary = SUMMARY.exec(line);
    if (summary) {
      count = Number(summary[1]);
      keys.push(i);
      inSummary = true;
      continue;
    }
    if (inSummary) {
      const listed = LISTED.exec(line);
      if (listed?.[1] !== undefined) tests.push(listed[1]);
      else inSummary = false;
    }
  }
  if (tests.length === 0) return null;
  return { tool: 'playwright', tests, keys, count };
}

function scanMocha(lines: readonly string[]): TestScan | null {
  const summary = lines.findIndex((l) => /^\s+\d+ failing$/.test(content(l)));
  if (summary === -1) return null;
  const tests: string[] = [];
  const keys = [summary];
  const ENTRY = /^\s{2}\d+\) (.+)$/;
  for (let i = summary + 1; i < lines.length; i++) {
    const entry = ENTRY.exec(content(lines[i] ?? ''));
    if (!entry?.[1]) continue;
    // Titles nest over several lines; the last part ends with a colon.
    const parts = [entry[1].trim()];
    let j = i;
    while (!parts[parts.length - 1]?.endsWith(':') && j + 1 < lines.length && j < i + 6) {
      j++;
      const next = content(lines[j] ?? '').trim();
      if (next === '') break;
      parts.push(next);
    }
    const title = parts.join(' ').replace(/:$/, '');
    tests.push(title);
    keys.push(i);
    i = j;
  }
  const count = Number(/(\d+)/.exec(content(lines[summary] ?? ''))?.[1] ?? tests.length);
  return { tool: 'mocha', tests, keys, count };
}

function scanPhpunit(lines: readonly string[]): TestScan | null {
  const header = lines.findIndex((l) =>
    /^There (?:was|were) \d+ (?:failure|error)s?:$/.test(content(l)),
  );
  if (header === -1) return null;
  const tests: string[] = [];
  const keys = [header];
  const ENTRY = /^\d+\) (\S+::\S+)$/;
  for (let i = header + 1; i < lines.length; i++) {
    const entry = ENTRY.exec(content(lines[i] ?? ''));
    if (entry?.[1] !== undefined) {
      tests.push(entry[1]);
      keys.push(i);
      const reason = content(lines[i + 1] ?? '').trim();
      if (reason) keys.push(i + 1);
    }
  }
  if (tests.length === 0) return null;
  return { tool: 'phpunit', tests, keys, count: tests.length };
}

const TEST_TIMEOUT =
  /Exceeded timeout of \d+ ?ms for a (?:test|hook)|Test timed out in \d+ ?ms|Failed: Timeout >\s*[\d.]+s|panic: test timed out after/;
const NETWORK_ERROR =
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENOTFOUND|ENETUNREACH)\b|socket hang up|Connection reset by peer|Could not resolve host|Temporary failure in name resolution|TLS handshake timeout|i\/o timeout|\b50[234] (?:Bad Gateway|Service Unavailable|Gateway Time-?out)\b|Read timed out|Connection timed out|Connection refused|rate limit exceeded|toomanyrequests/i;

export const detectTestFailure: Detector = (lines) => {
  const scanners = [
    scanPytest,
    scanJestVitest,
    scanPlaywright,
    scanMocha,
    scanNodeTest,
    scanGo,
    scanCargo,
    scanJvm,
    scanDotnet,
    scanRspec,
    scanPhpunit,
  ];
  for (const scan of scanners) {
    const result = scan(lines);
    if (!result) continue;
    const tests = uniq(result.tests).slice(0, MAX_TESTS);
    const count = result.count ?? tests.length;
    let flakyReason: string | null = null;
    if (lines.some((line) => TEST_TIMEOUT.test(line))) {
      flakyReason = 'A test timed out, which often passes on a re-run.';
    } else if (lines.some((line) => NETWORK_ERROR.test(line))) {
      flakyReason =
        'Network errors appear near the failure, so it may depend on an outside service.';
    }
    const summary =
      tests.length > 0
        ? `${plural(count, 'failing test')} (${result.tool}): ${listPreview(tests)}.`
        : `${result.tool} reported ${plural(count, 'failure')}.`;
    return finding('test_failure', result.tool, result.keys, summary, {
      failingTests: tests,
      errorCount: count,
      flakyReason,
    });
  }
  return null;
};

// ---------------------------------------------------------------------------------------
// Type checkers
// ---------------------------------------------------------------------------------------

interface ErrorScan {
  tool: string;
  keys: number[];
  first: string;
  count: number;
}

function scanErrors(
  lines: readonly string[],
  tool: string,
  patterns: RegExp[],
  describe: (m: RegExpExecArray) => string,
  summaryPattern?: RegExp,
): ErrorScan | null {
  const keys: number[] = [];
  let first: string | null = null;
  let reported: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    for (const pattern of patterns) {
      const match = pattern.exec(line);
      if (match) {
        keys.push(i);
        first ??= describe(match);
        break;
      }
    }
    if (summaryPattern) {
      const summary = summaryPattern.exec(line);
      if (summary) {
        reported = Number(summary[1]);
        keys.push(i);
      }
    }
  }
  if (first === null) return null;
  const errorLines = keys.filter((k) => patterns.some((p) => p.test(content(lines[k] ?? ''))));
  return { tool, keys, first, count: reported ?? errorLines.length };
}

const TSC_PAREN = /^(\S.*?\.(?:ts|tsx|mts|cts|vue))\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const TSC_PRETTY = /^(\S.*?\.(?:ts|tsx|mts|cts|vue)):(\d+):(\d+) - error (TS\d+): (.*)$/;
const TSC_SUMMARY = /^Found (\d+) errors?(?: in |\.)/;
const MYPY = /^(\S.*?\.pyi?):(\d+):(?:\d+:)? error: (.*?)(?:\s+\[[\w-]+\])?$/;
const MYPY_SUMMARY = /^Found (\d+) errors? in \d+ files?/;
const PYRIGHT = /^\s+(\S.*?\.pyi?):(\d+):(\d+) - error: (.*)$/;
const PYRIGHT_SUMMARY = /^(\d+) errors?, \d+ warnings?, \d+ (?:informations|notes)/;

const NEXT_TYPE_ERROR = /^Type error: (.+)$/;

function scanNextTypeError(lines: readonly string[]): ErrorScan | null {
  const index = lines.findIndex((l) => NEXT_TYPE_ERROR.test(content(l)));
  if (index === -1) return null;
  const keys = [index];
  let location = '';
  for (let i = index - 1; i >= Math.max(0, index - 3); i--) {
    const line = content(lines[i] ?? '').trim();
    if (/^\.?\/?\S+:\d+:\d+$/.test(line)) {
      keys.unshift(i);
      location = `${line} `;
      break;
    }
  }
  const message = NEXT_TYPE_ERROR.exec(content(lines[index] ?? ''))?.[1] ?? '';
  return { tool: 'next build', keys, first: `${location}${message}`, count: 1 };
}

export const detectTypeError: Detector = (lines) => {
  const scans = [
    scanErrors(
      lines,
      'tsc',
      [TSC_PAREN, TSC_PRETTY],
      (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''} ${m[5] ?? ''}`,
      TSC_SUMMARY,
    ),
    scanErrors(
      lines,
      'mypy',
      [MYPY],
      (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[3] ?? ''}`,
      MYPY_SUMMARY,
    ),
    scanErrors(
      lines,
      'pyright',
      [PYRIGHT],
      (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''}`,
      PYRIGHT_SUMMARY,
    ),
    scanNextTypeError(lines),
  ];
  const scan = scans.find((s) => s !== null);
  if (!scan) return null;
  return finding(
    'type_error',
    scan.tool,
    scan.keys,
    `${plural(scan.count, 'type error')} from ${scan.tool}; the first is ${scan.first.trim()}.`,
    { errorCount: scan.count },
  );
};

// ---------------------------------------------------------------------------------------
// Linters and formatters
// ---------------------------------------------------------------------------------------

const ESLINT_ERROR = /^\s+(\d+):(\d+)\s+error\s+(.+?)\s{2,}(@?[\w/-]+)$/;
const ESLINT_SUMMARY = /^✖ (\d+) problems? \((\d+) errors?/;
const ESLINT_MAX_WARNINGS = /^ESLint found too many warnings/;
const FLAKE8_STYLE = /^(\S.*?\.pyi?):(\d+):(\d+): ([A-Z]{1,4}\d{2,4}) (.*)$/;
const RUFF_FULL_CODE = /^([A-Z]{1,4}\d{2,4}) (?:\[\*\] )?(.+)$/;
const RUFF_FULL_LOCATION = /^\s*-->\s+(\S+):(\d+):(\d+)$/;
const RUFF_SUMMARY = /^Found (\d+) errors?\.?(?: \(\d+ fixed, \d+ remaining\)\.)?$/;
const WOULD_REFORMAT = /^(?:Would reformat|would reformat):? (\S+)$/;
const PRETTIER_FILE = /^\[warn\] (\S+\.\w+)$/;
const PRETTIER_SUMMARY = /^\[warn\] Code style issues found/;
const ACTIONLINT = /^(\S+\.ya?ml):(\d+):(\d+): (.+) \[([\w-]+)\]$/;
const GOLANGCI = /^(\S+\.go):(\d+):(\d+): (.+) \(([\w-]+)\)$/;

const SHELLCHECK_FILE = /^In (\S+) line (\d+):$/;
const SHELLCHECK_CODE = /^\s*\^-*\^? (SC\d{4}) \((\w+)\): (.+)$/;

function scanShellcheck(lines: readonly string[]): Finding | null {
  const keys: number[] = [];
  let first: string | null = null;
  let count = 0;
  let file: { name: string; line: string; index: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const header = SHELLCHECK_FILE.exec(line);
    if (header) {
      file = { name: header[1] ?? '', line: header[2] ?? '', index: i };
      continue;
    }
    const code = SHELLCHECK_CODE.exec(line);
    if (code && file) {
      count++;
      if (!keys.includes(file.index)) keys.push(file.index);
      keys.push(i);
      first ??= `${file.name}:${file.line} ${code[1] ?? ''} ${code[3] ?? ''}`;
    }
  }
  if (first === null) return null;
  return finding(
    'lint',
    'shellcheck',
    keys,
    `${plural(count, 'problem')} from ShellCheck; the first is ${first}.`,
    {
      errorCount: count,
    },
  );
}

export const detectLint: Detector = (lines) => {
  const shellcheck = scanShellcheck(lines);
  if (shellcheck) return shellcheck;
  // ESLint: error rows under a file header, and a ✖ summary.
  const eslint = scanErrors(
    lines,
    'eslint',
    [ESLINT_ERROR],
    (m) => `${m[3] ?? ''} (${m[4] ?? ''})`,
    ESLINT_SUMMARY,
  );
  if (eslint) {
    // Attach the file header (the closest preceding unindented line) to the first error.
    const firstError = eslint.keys.find((k) => ESLINT_ERROR.test(content(lines[k] ?? '')));
    const keys = [...eslint.keys];
    if (firstError !== undefined) {
      for (let i = firstError - 1; i >= Math.max(0, firstError - 40); i--) {
        const header = content(lines[i] ?? '');
        if (/^\S+\.\w+$/.test(header)) {
          keys.push(i);
          break;
        }
      }
    }
    return finding(
      'lint',
      'eslint',
      keys,
      `${plural(eslint.count, 'lint error')} from ESLint; the first is ${eslint.first}.`,
      { errorCount: eslint.count },
    );
  }
  const maxWarnings = lines.findIndex((line) => ESLINT_MAX_WARNINGS.test(content(line)));
  if (maxWarnings !== -1) {
    return finding(
      'lint',
      'eslint',
      [maxWarnings],
      'ESLint failed because there are too many warnings.',
    );
  }

  // Ruff or flake8, concise format.
  const flake8 = scanErrors(
    lines,
    lines.some((l) => /\bruff\b/.test(l)) ? 'ruff' : 'flake8',
    [FLAKE8_STYLE],
    (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''} ${m[5] ?? ''}`,
    RUFF_SUMMARY,
  );
  if (flake8) {
    return finding(
      'lint',
      flake8.tool,
      flake8.keys,
      `${plural(flake8.count, 'lint error')} from ${flake8.tool}; the first is ${flake8.first}.`,
      { errorCount: flake8.count },
    );
  }

  // Ruff, full format: a code line followed by a `-->` location line.
  const ruffKeys: number[] = [];
  let ruffFirst: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const code = RUFF_FULL_CODE.exec(content(lines[i] ?? ''));
    if (!code) continue;
    for (let j = i + 1; j <= Math.min(lines.length - 1, i + 2); j++) {
      const location = RUFF_FULL_LOCATION.exec(content(lines[j] ?? ''));
      if (location) {
        ruffKeys.push(i, j);
        ruffFirst ??= `${location[1] ?? ''}:${location[2] ?? ''} ${code[1] ?? ''} ${code[2] ?? ''}`;
        break;
      }
    }
  }
  if (ruffFirst !== null) {
    const summary = lines.findIndex((line) => RUFF_SUMMARY.test(content(line)));
    const count =
      summary === -1
        ? ruffKeys.length / 2
        : Number(RUFF_SUMMARY.exec(content(lines[summary] ?? ''))?.[1]);
    if (summary !== -1) ruffKeys.push(summary);
    return finding(
      'lint',
      'ruff',
      ruffKeys,
      `${plural(count, 'lint error')} from ruff; the first is ${ruffFirst}.`,
      { errorCount: count },
    );
  }

  // Formatters: ruff format / black --check, prettier --check.
  const reformat: number[] = [];
  const files: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = content(lines[i] ?? '');
    const wouldReformat = WOULD_REFORMAT.exec(line);
    const prettier = PRETTIER_FILE.exec(line);
    const file = wouldReformat?.[1] ?? prettier?.[1];
    if (file !== undefined) {
      reformat.push(i);
      files.push(file);
    } else if (PRETTIER_SUMMARY.test(line) || /files? would be reformatted/.test(line)) {
      reformat.push(i);
    }
  }
  if (files.length > 0) {
    const tool = lines.some((l) => PRETTIER_SUMMARY.test(content(l)))
      ? 'prettier'
      : lines.some((l) => /\bruff\b/.test(l))
        ? 'ruff format'
        : 'black';
    return finding(
      'lint',
      tool,
      reformat,
      `${plural(files.length, 'file')} not formatted (${tool}): ${listPreview(files)}.`,
      { errorCount: files.length },
    );
  }

  const golangci = scanErrors(
    lines,
    'golangci-lint',
    [GOLANGCI],
    (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''} (${m[5] ?? ''})`,
  );
  const actionlint = scanErrors(
    lines,
    'actionlint',
    [ACTIONLINT],
    (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''} (${m[5] ?? ''})`,
  );
  if (actionlint) {
    return finding(
      'lint',
      'actionlint',
      actionlint.keys,
      `${plural(actionlint.count, 'workflow error')} from actionlint; the first is ${actionlint.first}.`,
      { errorCount: actionlint.count },
    );
  }
  if (golangci) {
    return finding(
      'lint',
      'golangci-lint',
      golangci.keys,
      `${plural(golangci.count, 'lint error')} from golangci-lint; the first is ${golangci.first}.`,
      { errorCount: golangci.count },
    );
  }
  return null;
};

// ---------------------------------------------------------------------------------------
// Compilers and bundlers
// ---------------------------------------------------------------------------------------

const RUSTC = /^error(?:\[(E\d{4})\])?: (.+)$/;
const RUST_LOCATION = /^\s+--> (\S+):(\d+):(\d+)$/;
const SWIFT = /^(\S+\.swift):(\d+):(\d+): error: (.*)$/;
const C_FAMILY = /^(\S+\.(?:c|cc|cpp|cxx|h|hpp)):(\d+):(\d+): (?:fatal )?error: (.*)$/;
const JAVAC = /^(\S+\.java):(\d+): error: (.*)$/;
const MAVEN_COMPILER = /^\[ERROR\] (\S+\.java):\[(\d+),(\d+)\] (.*)$/;
const KOTLIN = /^e: (?:file:\/\/)?(\S+\.kts?):(\d+):(\d+) (.*)$/;
const DOTNET = /^(\S.*?\.cs)\((\d+),(\d+)\): error (CS\d{4}): (.*?)(?: \[\S+\])?$/;
const GO_FILE_ERROR = /^(\S+\.go):(\d+):(\d+): (.*)$/;
const GO_PACKAGE_HEADER = /^# \S+$/;

export const detectCompileError: Detector = (lines) => {
  const compilers: {
    tool: string;
    patterns: RegExp[];
    describe: (m: RegExpExecArray) => string;
  }[] = [
    {
      tool: 'gcc/clang',
      patterns: [C_FAMILY],
      describe: (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''}`,
    },
    {
      tool: 'swift',
      patterns: [SWIFT],
      describe: (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''}`,
    },
    {
      tool: 'javac',
      patterns: [JAVAC, MAVEN_COMPILER],
      describe: (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[m.length - 1] ?? ''}`,
    },
    {
      tool: 'kotlinc',
      patterns: [KOTLIN],
      describe: (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''}`,
    },
    {
      tool: 'dotnet build',
      patterns: [DOTNET],
      describe: (m) => `${m[1] ?? ''}:${m[2] ?? ''} ${m[4] ?? ''} ${m[5] ?? ''}`,
    },
  ];
  for (const compiler of compilers) {
    const scan = scanErrors(lines, compiler.tool, compiler.patterns, compiler.describe);
    if (scan) {
      return finding(
        'build_error',
        compiler.tool,
        scan.keys,
        `${plural(scan.count, 'compile error')} (${compiler.tool}); the first is ${scan.first}.`,
        { errorCount: scan.count },
      );
    }
  }

  // Rust: `error[E0308]: mismatched types` followed by a `-->` location.
  const rustKeys: number[] = [];
  let rustFirst: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const error = RUSTC.exec(content(lines[i] ?? ''));
    if (!error) continue;
    const location = RUST_LOCATION.exec(content(lines[i + 1] ?? ''));
    if (location) {
      rustKeys.push(i, i + 1);
      rustFirst ??= `${location[1] ?? ''}:${location[2] ?? ''} ${error[2] ?? ''}`;
    } else if (/could not compile/.test(error[2] ?? '')) {
      rustKeys.push(i);
    }
  }
  if (rustFirst !== null) {
    const clippy = lines.some((l) => /\bclippy\b/.test(l));
    const errors = rustKeys.filter(
      (k) => RUSTC.test(content(lines[k] ?? '')) && RUST_LOCATION.test(content(lines[k + 1] ?? '')),
    );
    return finding(
      clippy ? 'lint' : 'build_error',
      clippy ? 'clippy' : 'cargo',
      rustKeys,
      `${plural(errors.length, clippy ? 'lint error' : 'compile error')} (${clippy ? 'clippy' : 'cargo'}); the first is ${rustFirst}.`,
      { errorCount: errors.length },
    );
  }

  // Go: file errors that follow a `# package` header from `go build` or `go vet`.
  const goKeys: number[] = [];
  let goFirst: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (!GO_PACKAGE_HEADER.test(content(lines[i] ?? ''))) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 30); j++) {
      const error = GO_FILE_ERROR.exec(content(lines[j] ?? ''));
      if (!error) break;
      if (goKeys.length === 0) goKeys.push(i);
      goKeys.push(j);
      goFirst ??= `${error[1] ?? ''}:${error[2] ?? ''} ${error[4] ?? ''}`;
    }
  }
  if (goFirst !== null) {
    const count = goKeys.length - 1;
    const vet = lines.some((l) => /^(?:##\[group\]Run )?go vet\b/.test(content(l)));
    if (vet) {
      return finding(
        'lint',
        'go vet',
        goKeys,
        `${plural(count, 'problem')} from go vet; the first is ${goFirst}.`,
        {
          errorCount: count,
        },
      );
    }
    return finding(
      'build_error',
      'go build',
      goKeys,
      `${plural(count, 'compile error')} (go build); the first is ${goFirst}.`,
      {
        errorCount: count,
      },
    );
  }
  return null;
};

const BUNDLER_ERRORS: { pattern: RegExp; tool: string }[] = [
  { pattern: /^Failed to compile\.?$/, tool: 'webpack' },
  { pattern: /^Module not found: Error: Can't resolve/, tool: 'webpack' },
  { pattern: /^ERROR in \S/, tool: 'webpack' },
  { pattern: /^error during build:$/, tool: 'vite' },
  { pattern: /Could not resolve "[^"]+" from "[^"]+"/, tool: 'vite' },
  { pattern: /^> Build error occurred/, tool: 'next build' },
  { pattern: /^Failed to compile\.\s*$/, tool: 'next build' },
];
const DOCKER_ERROR =
  /^(?:#\d+ )?ERROR: (?:failed to (?:solve|build)|process ".*" did not complete successfully)/;
const DOCKER_ERROR_RAW = /^(?:#\d+ )?ERROR(?: \[[^\]]+\])?:? /;

export const detectBuildError: Detector = (lines) => {
  for (const { pattern, tool } of BUNDLER_ERRORS) {
    const index = lines.findIndex((line) => pattern.test(content(line)));
    if (index !== -1) {
      const next = lines.slice(index + 1, index + 4).findIndex((l) => content(l).trim() !== '');
      const keys = next === -1 ? [index] : [index, index + 1 + next];
      return finding(
        'build_error',
        tool,
        keys,
        `The ${tool} build failed: ${content(lines[keys[keys.length - 1] ?? index] ?? '').trim()}`,
      );
    }
  }
  // Terraform prints boxed diagnostics: `│ Error: ...` then `│   on main.tf line 14, ...`.
  const terraform = lines.findIndex((line) => /^│? ?Error: \S/.test(content(line)));
  if (terraform !== -1 && lines.some((l) => /^│?\s+on \S+\.tf line \d+/.test(content(l)))) {
    const keys = [terraform];
    const where = lines.findIndex(
      (l, i) => i > terraform && /^│?\s+on \S+\.tf line \d+/.test(content(l)),
    );
    if (where !== -1 && where - terraform < 6) keys.push(where);
    const message = content(lines[terraform] ?? '').replace(/^│ ?/, '');
    const place =
      where === -1
        ? ''
        : ` (${content(lines[where] ?? '')
            .replace(/^│?\s+on /, '')
            .replace(/,.*$/, '')})`;
    return finding('build_error', 'terraform', keys, `Terraform failed: ${message}${place}.`);
  }
  const docker = lines.findIndex((line) => DOCKER_ERROR.test(line));
  if (docker !== -1) {
    const keys = [docker];
    // BuildKit repeats the failing command as `#12 ERROR: process "..."` lines; keep them.
    for (let i = 0; i < lines.length; i++) {
      if (i !== docker && DOCKER_ERROR_RAW.test(lines[i] ?? '')) keys.push(i);
    }
    return finding(
      'build_error',
      'docker',
      keys,
      `The Docker build failed: ${(lines[docker] ?? '').trim()}`,
    );
  }
  return null;
};

// ---------------------------------------------------------------------------------------
// Network problems and dependency installs
// ---------------------------------------------------------------------------------------

const ERRORISH = /\b(?:err(?:or)?|ERR!|fatal|failed|failure)\b|##\[error\]/i;
const WARNISH = /\bwarn(?:ing)?\b/i;

export const detectNetwork: Detector = (lines) => {
  const keys: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (NETWORK_ERROR.test(line) && ERRORISH.test(line) && !WARNISH.test(line)) keys.push(i);
  }
  if (keys.length === 0) return null;
  const first = content(lines[keys[0] ?? 0] ?? '').trim();
  return finding('infrastructure', null, keys, `A network error stopped the job: ${first}`, {
    flakyReason: 'Network errors usually pass on a re-run.',
  });
};

const NPM_CODE = /^npm (?:ERR!|error) code (E[A-Z0-9_]+)$/;
const NPM_DETAIL = /^npm (?:ERR!|error) (?!code\b|A complete log|\s*$)(.+)$/;
const DEPENDENCY_PATTERNS: { pattern: RegExp; tool: string }[] = [
  { pattern: /\bERR_PNPM_[A-Z_]+\b/, tool: 'pnpm' },
  { pattern: /\bYN0028\b|The lockfile would have been modified by this install/, tool: 'yarn' },
  {
    pattern:
      /^error (?:An unexpected error occurred|Couldn't find package|Your lockfile needs to be updated)/,
    tool: 'yarn',
  },
  {
    pattern:
      /^ERROR: (?:Could not find a version that satisfies the requirement|No matching distribution found for)/,
    tool: 'pip',
  },
  {
    pattern:
      /^ERROR: (?:ResolutionImpossible|Cannot install .* because these package versions have conflicting dependencies)/,
    tool: 'pip',
  },
  { pattern: /^ERROR: (?:Failed building wheel for|Could not build wheels for)/, tool: 'pip' },
  { pattern: /^\s*× No solution found when resolving dependencies/, tool: 'uv' },
  { pattern: /version solving failed\.?$/, tool: 'poetry' },
  {
    pattern: /^go: .*(?:module .* not found|missing go\.sum entry|unknown revision)/,
    tool: 'go mod',
  },
  { pattern: /^error: failed to select a version for/, tool: 'cargo' },
  { pattern: /^Could not find gem '/, tool: 'bundler' },
  {
    pattern:
      /^Your (?:requirements could not be resolved to an installable set of packages|lock file does not contain a compatible set of packages)/,
    tool: 'composer',
  },
];

export const detectDependencyInstall: Detector = (lines) => {
  for (let i = 0; i < lines.length; i++) {
    const code = NPM_CODE.exec(content(lines[i] ?? ''));
    if (!code) continue;
    const keys = [i];
    for (let j = i + 1; j < Math.min(lines.length, i + 12) && keys.length < 5; j++) {
      if (NPM_DETAIL.test(content(lines[j] ?? ''))) keys.push(j);
    }
    const detail = NPM_DETAIL.exec(content(lines[keys[1] ?? i] ?? ''))?.[1]?.trim();
    return finding(
      'dependency_install',
      'npm',
      keys,
      `npm could not install dependencies (${code[1] ?? 'error'})${detail ? `: ${detail}` : '.'}`,
    );
  }
  for (const { pattern, tool } of DEPENDENCY_PATTERNS) {
    const index = lines.findIndex((line) => pattern.test(content(line)));
    if (index !== -1) {
      return finding(
        'dependency_install',
        tool,
        [index],
        `${tool} could not install dependencies: ${content(lines[index] ?? '').trim()}`,
      );
    }
  }
  return null;
};

// ---------------------------------------------------------------------------------------
// Cancellation and the fallback
// ---------------------------------------------------------------------------------------

export const detectCancelled: Detector = (lines) => {
  const index = lines.findIndex((line) => /^##\[error\]The operation was canceled\.$/.test(line));
  if (index === -1) return null;
  return finding(
    'cancelled',
    null,
    [index],
    'The job was cancelled before it finished, often because another job in the run failed first.',
  );
};

const PROCESS_EXIT = /^##\[error\]Process completed with exit code (\d+)\.$/;
const FAILURE_WORDS = /\b(?:error|failed|failure|fatal|exception|traceback)\b/i;
// The last line of a traceback: `KeyError: 'X'`, `pkg.errors.ConfigError: ...`.
const EXCEPTION_LINE = /^(?:[\w.]+\.)?[A-Z]\w*(?:Error|Exception)(?::|$)/;

export const detectFallback: Detector = (lines) => {
  const annotated: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.startsWith('##[error]') && !PROCESS_EXIT.test(line)) annotated.push(i);
  }
  if (annotated.length > 0) {
    return finding(
      'unknown',
      null,
      annotated,
      `The step failed: ${content(lines[annotated[0] ?? 0] ?? '').trim()}`,
    );
  }
  // No annotation: take the last few lines that read like an error before the exit line.
  const exit = lines.findIndex((line) => PROCESS_EXIT.test(line));
  const end = exit === -1 ? lines.length : exit;
  const keys: number[] = [];
  for (let i = end - 1; i >= Math.max(0, end - 200) && keys.length < 5; i--) {
    const line = lines[i] ?? '';
    if ((FAILURE_WORDS.test(line) || EXCEPTION_LINE.test(line)) && !line.startsWith('##['))
      keys.push(i);
  }
  if (keys.length === 0) {
    for (let i = end - 1; i >= 0; i--) {
      const line = lines[i] ?? '';
      if (line.trim() !== '' && !line.startsWith('##[')) {
        keys.push(i);
        break;
      }
    }
  }
  if (exit !== -1) keys.push(exit);
  const firstKey = Math.min(...keys);
  const summaryLine = Number.isFinite(firstKey) ? content(lines[firstKey] ?? '').trim() : '';
  return finding(
    'unknown',
    null,
    keys,
    summaryLine
      ? `The step failed; the last error-like line is: ${summaryLine}`
      : 'The step failed without a clear error line.',
  );
};

export function exitCode(lines: readonly string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = PROCESS_EXIT.exec(lines[i] ?? '');
    if (match) return Number(match[1]);
  }
  return null;
}

/** Detectors in priority order: the first finding wins. */
export const DETECTORS: readonly Detector[] = [
  detectTimeout,
  detectRunnerProblem,
  detectOutOfMemory,
  detectTestFailure,
  detectTypeError,
  detectLint,
  detectCompileError,
  detectNetwork,
  detectDependencyInstall,
  detectBuildError,
  detectCancelled,
  detectFallback,
];
