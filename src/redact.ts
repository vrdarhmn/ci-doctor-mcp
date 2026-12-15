/**
 * Remove credentials from log text before it leaves the server.
 *
 * GitHub masks the repository's own secrets as `***`, but logs can still hold tokens that
 * were never registered as secrets, for example a key printed by a misconfigured script.
 * These patterns cover the common token formats; anything they match is replaced with
 * `[redacted]` so it never reaches the model or the person reading the answer.
 */

const TOKEN_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g, // GitHub fine-grained tokens
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic keys
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g, // other provider keys in the sk- format
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab tokens
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
];

// `Authorization: Bearer abc` and `Authorization: token abc`.
const AUTH_HEADER = /\b(authorization\s*[:=]\s*(?:bearer|token|basic)\s+)[^\s'"]+/gi;
// `password=abc123`, `API_KEY: x9f...`, `client_secret="..."`. Values already masked as *** stay.
// Only values that look like a credential (letters and digits, 6+ characters) are
// redacted, so type annotations such as `token: Optional[str]` in an error line survive.
const KEY_VALUE =
  /\b((?:[a-z0-9_]*_)?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*['"]?)(?!\*\*\*)([^\s'",;]{6,})/gi;

function looksLikeCredential(value: string): boolean {
  return /[a-z]/i.test(value) && /\d/.test(value) && !/[[\]()]/.test(value);
}
// Connection strings with an inline password: scheme://user:password@host
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/gi;
const PRIVATE_KEY_LINE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

export const REDACTED = '[redacted]';

export function redactLine(line: string): string {
  if (PRIVATE_KEY_LINE.test(line)) return REDACTED;
  let out = line;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out.replace(AUTH_HEADER, `$1${REDACTED}`);
  out = out.replace(KEY_VALUE, (match, key: string, value: string) =>
    looksLikeCredential(value) ? `${key}${REDACTED}` : match,
  );
  out = out.replace(URL_PASSWORD, `$1${REDACTED}$3`);
  return out;
}

/**
 * Redact a block of lines. Lines between a private-key header and its footer are dropped
 * as a whole, because the body of a key matches none of the token patterns.
 */
export function redactLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inKey = false;
  for (const line of lines) {
    if (PRIVATE_KEY_LINE.test(line)) {
      inKey = !/-----END [A-Z ]*PRIVATE KEY-----/.test(line);
      out.push(REDACTED);
      continue;
    }
    if (inKey) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) inKey = false;
      out.push(REDACTED);
      continue;
    }
    out.push(redactLine(line));
  }
  return out;
}
