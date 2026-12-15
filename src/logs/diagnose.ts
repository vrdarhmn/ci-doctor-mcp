/**
 * Turn one raw job log into a diagnosis: what kind of failure it is, which lines show it,
 * a short excerpt around them, and what to try next.
 */
import { redactLine, redactLines } from '../redact.js';
import { DETECTORS, exitCode as findExitCode } from './detectors.js';
import { normalizeLog, sectionAt } from './normalize.js';
import type { FailureCategory, Finding, LogDiagnosis, NumberedLine } from './types.js';

const BEFORE = 15;
const AFTER = 25;
const MAX_EXCERPT = 60;
const MAX_LINE_CHARS = 500;

function clip(text: string): string {
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)} …[cut]` : text;
}

/** The first finding in priority order. The fallback detector always answers. */
export function detect(lines: readonly string[]): Finding {
  for (const detector of DETECTORS) {
    const result = detector(lines);
    if (result) return result;
  }
  // Unreachable: the fallback detector never returns null. Kept for the type checker.
  return {
    category: 'unknown',
    tool: null,
    keyLines: [],
    failingTests: [],
    errorCount: null,
    summary: 'The step failed without a clear error line.',
    flakyReason: null,
  };
}

const NEXT_STEPS: Record<FailureCategory, (tool: string | null) => string> = {
  test_failure: (tool) =>
    `Run the failing tests locally${tool ? ` with ${tool}` : ''} and read the assertion lines above; fix the code or the test, not the CI config.`,
  type_error: (tool) =>
    `Run ${tool ?? 'the type checker'} locally and fix the first error; later errors are often caused by it.`,
  lint: (tool) =>
    `Run ${tool ?? 'the linter'} locally${tool === 'prettier' || tool === 'black' || tool === 'ruff format' ? ' in write mode to reformat the files' : ' and fix the reported rules'}, then commit the result.`,
  build_error: (tool) =>
    `Reproduce the build locally${tool ? ` (${tool})` : ''} and fix the first compile error shown.`,
  dependency_install: (tool) =>
    `Check the lockfile and version ranges${tool ? ` for ${tool}` : ''}: a conflict or a missing package is usually fixed by updating the lockfile in the same commit as package changes.`,
  timeout: () =>
    'Re-run once to rule out a slow runner. If it times out again, look for a hanging test or step and add a per-test timeout before raising the job limit.',
  out_of_memory: (tool) =>
    `Lower parallelism or raise the memory limit${tool === 'node' ? ' (for example NODE_OPTIONS=--max-old-space-size)' : ''}, or move to a larger runner.`,
  infrastructure: () =>
    'Re-run the failed jobs. If it keeps happening, check the service or registry status and add retries around the network step.',
  cancelled: () =>
    'Look at the other jobs in the run: a cancelled job usually means another job failed first or a newer push cancelled this run.',
  unknown: () => 'Open the excerpt and read the lines above the first error marker.',
};

export function nextStepFor(category: FailureCategory, tool: string | null): string {
  return NEXT_STEPS[category](tool);
}

export function diagnoseLog(raw: string): LogDiagnosis {
  const { lines, sections } = normalizeLog(raw);
  const result = detect(lines);
  const keys = result.keyLines.filter((k) => k >= 0 && k < lines.length);
  // Redact the whole log at once, so a private key that spans lines is caught.
  const safe = redactLines(lines);

  const errorLines: NumberedLine[] = keys.map((k) => ({
    line: k + 1,
    text: clip(safe[k] ?? ''),
  }));

  let excerpt = { startLine: 0, endLine: 0, text: '' };
  const first = keys[0];
  if (first !== undefined) {
    // Stay inside the failing step: lines from earlier steps are set-up noise.
    const stepStart = sectionAt(sections, first)?.start ?? 0;
    const start = Math.max(stepStart, first - BEFORE);
    // Stop at the job's exit line: what follows it is runner clean-up, not the failure.
    const exitLine = lines.findIndex(
      (l, i) => i >= first && /Process completed with exit code \d+/.test(l),
    );
    const stop = exitLine === -1 ? lines.length : exitLine + 1;
    const end = Math.min(stop, first + AFTER + 1, start + MAX_EXCERPT);
    excerpt = {
      startLine: start + 1,
      endLine: end,
      text: safe.slice(start, end).map(clip).join('\n'),
    };
  }

  const section = first === undefined ? null : (sectionAt(sections, first)?.title ?? null);
  return {
    category: result.category,
    tool: result.tool,
    summary: clip(redactLine(result.summary)),
    failingTests: result.failingTests.map((t) => clip(redactLine(t))),
    errorLines,
    excerpt,
    exitCode: findExitCode(lines),
    section: section === null ? null : clip(redactLine(section)),
    possiblyFlaky: result.flakyReason !== null,
    flakyReason: result.flakyReason,
    nextStep: nextStepFor(result.category, result.tool),
  };
}
