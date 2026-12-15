/**
 * Turn a raw GitHub Actions job log into clean, numbered lines.
 *
 * GitHub prefixes every line with an ISO timestamp and keeps ANSI colour codes from the
 * tools that ran. Both are noise for a reader and for the detectors, so they are removed.
 * Workflow commands such as `##[group]` and `##[error]` are kept, because they mark step
 * boundaries and the lines GitHub itself flagged.
 */

const TIMESTAMP = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
// CSI sequences (colours, cursor moves) and OSC sequences (hyperlinks, titles).
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export interface Section {
  /** Step title, for example `Run npm test`, or `Set up job`. */
  title: string;
  /** 0-based index of the first line of the section. */
  start: number;
  /** 0-based index one past the last line of the section. */
  end: number;
}

export interface NormalizedLog {
  lines: string[];
  sections: Section[];
}

export function normalizeLog(raw: string): NormalizedLog {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const lines = rawLines.map((line) => line.replace(TIMESTAMP, '').replace(ANSI, ''));
  return { lines, sections: findSections(lines) };
}

/**
 * Steps in a job log start with a top-level `##[group]Run <command>` line (or `##[group]`
 * with another title for set-up steps). Nested groups inside a step are rare, so each
 * top-level group opening starts a new section that runs until the next one.
 */
function findSections(lines: string[]): Section[] {
  const starts: { title: string; start: number }[] = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.startsWith('##[group]')) {
      if (depth === 0) starts.push({ title: line.slice('##[group]'.length).trim(), start: i });
      depth++;
    } else if (line.startsWith('##[endgroup]')) {
      depth = Math.max(0, depth - 1);
    }
  }
  return starts.map((s, i) => ({
    title: s.title,
    start: s.start,
    end: starts[i + 1]?.start ?? lines.length,
  }));
}

/** The section that contains a line, if any. */
export function sectionAt(sections: Section[], index: number): Section | undefined {
  return sections.find((s) => index >= s.start && index < s.end);
}
