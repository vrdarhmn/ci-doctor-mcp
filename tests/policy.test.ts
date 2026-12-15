import { describe, expect, it } from 'vitest';
import { parseRepo, RepoPolicy } from '../src/policy.js';

describe('parseRepo', () => {
  it('accepts owner/repo', () => {
    expect(parseRepo(' acme/shop-api ')).toEqual({ owner: 'acme', repo: 'shop-api' });
    expect(parseRepo('octo-org/my.repo_v2')).toEqual({ owner: 'octo-org', repo: 'my.repo_v2' });
  });

  it.each([
    'acme',
    'acme/',
    '/repo',
    'acme/shop/api',
    '-acme/repo',
    'acme/..',
    'acme/.',
    'a/b c',
    '../etc/passwd',
  ])('rejects %j', (value) => {
    expect(parseRepo(value)).toBeNull();
  });
});

describe('RepoPolicy', () => {
  it('allows everything when empty', () => {
    const policy = RepoPolicy.fromList('');
    expect(policy.restricted).toBe(false);
    expect(policy.allows({ owner: 'any', repo: 'thing' })).toBe(true);
  });

  it('matches exact repositories and owner wildcards, ignoring case', () => {
    const policy = RepoPolicy.fromList('Acme/*, octo/api');
    expect(policy.restricted).toBe(true);
    expect(policy.describe()).toBe('acme/*, octo/api');
    expect(policy.allows({ owner: 'acme', repo: 'anything' })).toBe(true);
    expect(policy.allows({ owner: 'OCTO', repo: 'API' })).toBe(true);
    expect(policy.allows({ owner: 'octo', repo: 'web' })).toBe(false);
    expect(policy.allows({ owner: 'acme-evil', repo: 'x' })).toBe(false);
  });

  it('rejects an invalid pattern', () => {
    expect(() => RepoPolicy.fromList('acme/*/x')).toThrow(/not a valid repository pattern/);
  });
});
