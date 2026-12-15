/**
 * Score the log diagnosis against hand-labelled job logs.
 *
 *   node dist/eval/run.js [--set cases|holdout|holdout2] [--gate 0.9] [--json]
 *
 * Each set is a folder of `.log` files plus `labels.json`. Metrics:
 * - category accuracy: the failure category matches the label
 * - tool accuracy: the detected tool matches the label
 * - test precision and recall, over all failing tests named in the set
 * - key-line hit rate: one of the returned error lines contains the label's key text
 * - flaky flag accuracy, for cases that say whether the failure looks flaky
 *
 * With --gate, the command fails when category accuracy or key-line hit rate is below it.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnoseLog } from '../logs/diagnose.js';

interface Label {
  category: string;
  tool: string | null;
  failingTests: string[];
  mustContain: string;
  possiblyFlaky?: boolean;
}

interface CaseResult {
  name: string;
  categoryOk: boolean;
  toolOk: boolean;
  keyLineOk: boolean;
  flakyOk: boolean | null;
  truePositives: number;
  predicted: number;
  expected: number;
  got: { category: string; tool: string | null; failingTests: string[] };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function ratio(a: number, b: number): number {
  return b === 0 ? 1 : a / b;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

async function main(): Promise<number> {
  const set = arg('--set') ?? 'cases';
  const gate = arg('--gate');
  if (!/^[a-z0-9-]+$/.test(set)) {
    process.stderr.write('--set takes the name of a folder in evals/, for example "holdout".\n');
    return 2;
  }
  const dir = path.join(ROOT, 'evals', set);
  const labels = JSON.parse(await readFile(path.join(dir, 'labels.json'), 'utf8')) as Record<
    string,
    Label
  >;
  const files = (await readdir(dir)).filter((f) => f.endsWith('.log')).sort();

  const results: CaseResult[] = [];
  for (const file of files) {
    const name = file.slice(0, -'.log'.length);
    const label = labels[name];
    if (!label) throw new Error(`No label for ${file}.`);
    const d = diagnoseLog(await readFile(path.join(dir, file), 'utf8'));
    const expected = new Set(label.failingTests);
    const truePositives = d.failingTests.filter((t) => expected.has(t)).length;
    results.push({
      name,
      categoryOk: d.category === label.category,
      toolOk: d.tool === label.tool,
      keyLineOk: d.errorLines.some((l) => l.text.includes(label.mustContain)),
      flakyOk: label.possiblyFlaky === undefined ? null : d.possiblyFlaky === label.possiblyFlaky,
      truePositives,
      predicted: d.failingTests.length,
      expected: expected.size,
      got: { category: d.category, tool: d.tool, failingTests: d.failingTests },
    });
  }
  if (results.length !== Object.keys(labels).length) {
    throw new Error('labels.json and the .log files do not match one to one.');
  }

  const n = results.length;
  const tp = results.reduce((s, r) => s + r.truePositives, 0);
  const flakyCases = results.filter((r) => r.flakyOk !== null);
  const metrics = {
    set,
    cases: n,
    categoryAccuracy: ratio(results.filter((r) => r.categoryOk).length, n),
    toolAccuracy: ratio(results.filter((r) => r.toolOk).length, n),
    testPrecision: ratio(
      tp,
      results.reduce((s, r) => s + r.predicted, 0),
    ),
    testRecall: ratio(
      tp,
      results.reduce((s, r) => s + r.expected, 0),
    ),
    keyLineHitRate: ratio(results.filter((r) => r.keyLineOk).length, n),
    flakyFlagAccuracy: ratio(flakyCases.filter((r) => r.flakyOk).length, flakyCases.length),
  };

  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ metrics, results }, null, 2)}\n`);
  } else {
    process.stdout.write(`Eval set "${set}": ${String(n)} job logs\n`);
    process.stdout.write(`  category accuracy   ${pct(metrics.categoryAccuracy)}\n`);
    process.stdout.write(`  tool accuracy       ${pct(metrics.toolAccuracy)}\n`);
    process.stdout.write(`  test precision      ${pct(metrics.testPrecision)}\n`);
    process.stdout.write(`  test recall         ${pct(metrics.testRecall)}\n`);
    process.stdout.write(`  key-line hit rate   ${pct(metrics.keyLineHitRate)}\n`);
    process.stdout.write(
      `  flaky flag accuracy ${pct(metrics.flakyFlagAccuracy)} (${String(flakyCases.length)} labelled)\n`,
    );
    const misses = results.filter(
      (r) =>
        !r.categoryOk ||
        !r.toolOk ||
        !r.keyLineOk ||
        r.flakyOk === false ||
        r.truePositives !== r.expected ||
        r.predicted !== r.expected,
    );
    for (const r of misses) {
      const label = labels[r.name];
      process.stdout.write(
        `  miss: ${r.name}: got ${r.got.category}/${String(r.got.tool)} tests=${JSON.stringify(r.got.failingTests)}; want ${String(label?.category)}/${String(label?.tool)}${r.keyLineOk ? '' : ' (key line missing)'}\n`,
      );
    }
  }

  if (gate !== undefined) {
    const threshold = Number(gate);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      process.stderr.write('--gate takes a number between 0 and 1, for example 0.9.\n');
      return 2;
    }
    if (metrics.categoryAccuracy < threshold || metrics.keyLineHitRate < threshold) {
      process.stderr.write(`Eval gate failed: below ${pct(threshold)}.\n`);
      return 1;
    }
    process.stderr.write(`Eval gate passed (${pct(threshold)}).\n`);
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
