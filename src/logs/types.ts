export const FAILURE_CATEGORIES = [
  'test_failure',
  'type_error',
  'lint',
  'build_error',
  'dependency_install',
  'timeout',
  'out_of_memory',
  'infrastructure',
  'cancelled',
  'unknown',
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

/** A detector's finding. Line indexes are 0-based into the normalized log. */
export interface Finding {
  category: FailureCategory;
  /** The tool that produced the failure, for example `pytest` or `tsc`. */
  tool: string | null;
  /** Indexes of the lines that show the failure, in log order. */
  keyLines: number[];
  /** Failing test ids, for test failures. */
  failingTests: string[];
  /** Number of errors the tool reported, when it says. */
  errorCount: number | null;
  /** One sentence for a person. */
  summary: string;
  /** Why this failure may pass on a retry, if it looks that way. */
  flakyReason: string | null;
}

export interface NumberedLine {
  /** 1-based line number in the normalized log, as `get_job_log` counts them. */
  line: number;
  text: string;
}

export interface LogDiagnosis {
  category: FailureCategory;
  tool: string | null;
  summary: string;
  failingTests: string[];
  errorLines: NumberedLine[];
  excerpt: { startLine: number; endLine: number; text: string };
  exitCode: number | null;
  /** The step section the main error sits in, when the log shows step groups. */
  section: string | null;
  possiblyFlaky: boolean;
  flakyReason: string | null;
  nextStep: string;
}
