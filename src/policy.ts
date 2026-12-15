/** Which repositories the server may read, and how repository names are checked. */
import type { RepoRef } from './github/types.js';

// GitHub owner names: letters, digits and single hyphens, up to 39 characters.
// Repository names: letters, digits, `.`, `_` and `-`, up to 100 characters.
const REPO_PATTERN = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

export function parseRepo(value: string): RepoRef | null {
  const match = REPO_PATTERN.exec(value.trim());
  if (!match?.[1] || !match[2]) return null;
  if (match[2] === '.' || match[2] === '..') return null;
  return { owner: match[1], repo: match[2] };
}

/**
 * An allow-list such as `acme/*, octo-org/api`. An empty list allows every repository the
 * token can read; the HTTP mode refuses to start without one.
 */
export class RepoPolicy {
  private readonly rules: { owner: string; repo: string | null }[];

  constructor(patterns: readonly string[]) {
    this.rules = [];
    for (const raw of patterns) {
      const pattern = raw.trim();
      if (!pattern) continue;
      const wildcard = /^([A-Za-z0-9-]{1,39})\/\*$/.exec(pattern);
      if (wildcard?.[1]) {
        this.rules.push({ owner: wildcard[1].toLowerCase(), repo: null });
        continue;
      }
      const repo = parseRepo(pattern);
      if (!repo)
        throw new Error(
          `"${pattern}" is not a valid repository pattern (use owner/repo or owner/*).`,
        );
      this.rules.push({ owner: repo.owner.toLowerCase(), repo: repo.repo.toLowerCase() });
    }
  }

  static fromList(value: string | undefined): RepoPolicy {
    return new RepoPolicy((value ?? '').split(','));
  }

  get restricted(): boolean {
    return this.rules.length > 0;
  }

  describe(): string {
    return this.rules.map((r) => `${r.owner}/${r.repo ?? '*'}`).join(', ');
  }

  allows(repo: RepoRef): boolean {
    if (this.rules.length === 0) return true;
    const owner = repo.owner.toLowerCase();
    const name = repo.repo.toLowerCase();
    return this.rules.some((r) => r.owner === owner && (r.repo === null || r.repo === name));
  }
}
