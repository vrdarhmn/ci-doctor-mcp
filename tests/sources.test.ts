import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CachedSource, TtlCache } from '../src/github/cache.js';
import { FixtureSource } from '../src/github/fixtures.js';
import { DEMO, DEMO_REPO, job, MemorySource } from './helpers.js';

describe('FixtureSource', () => {
  const source = new FixtureSource(DEMO);

  it('lists failed runs newest first, using the last attempt for the outcome', async () => {
    const runs = await source.listRuns(DEMO_REPO, { status: 'failure', perPage: 10 });
    expect(runs.map((r) => r.id)).toEqual([9006, 9005, 9003, 9002]);
    // 9007 failed on its first attempt but passed when re-run.
    const all = await source.listRuns(DEMO_REPO, { perPage: 50 });
    expect(all.find((r) => r.id === 9007)).toMatchObject({ conclusion: 'success', runAttempt: 2 });
  });

  it('filters by branch and workflow', async () => {
    expect(
      (await source.listRuns(DEMO_REPO, { branch: 'feature/discounts', perPage: 10 })).map(
        (r) => r.id,
      ),
    ).toEqual([9006]);
    expect(
      (await source.listRuns(DEMO_REPO, { workflow: 'nightly.yml', perPage: 10 })).map((r) => r.id),
    ).toEqual([9002]);
  });

  it('serves jobs per attempt and their logs', async () => {
    const first = await source.listJobs(DEMO_REPO, 9007, 1);
    const latest = await source.listJobs(DEMO_REPO, 9007);
    expect(first.find((j) => j.name === 'test')?.conclusion).toBe('failure');
    expect(latest.every((j) => j.conclusion === 'success')).toBe(true);
    const log = await source.getJobLog(DEMO_REPO, first[0]?.id ?? 0);
    expect(log).toContain('##[group]');
  });

  it('refuses names that could leave the data folder', async () => {
    await expect(source.listRuns({ owner: '..', repo: 'x' }, { perPage: 1 })).rejects.toMatchObject(
      { code: 'not_found' },
    );
    await expect(
      source.listRuns({ owner: 'acme', repo: '../../etc' }, { perPage: 1 }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('reports unknown repositories, runs and logs as errors', async () => {
    await expect(source.getRun({ owner: 'nobody', repo: 'x' }, 1)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(source.getRun(DEMO_REPO, 1)).rejects.toMatchObject({ code: 'not_found' });
    await expect(source.listJobs(DEMO_REPO, 9001, 5)).rejects.toMatchObject({ code: 'not_found' });
    await expect(source.getJobLog(DEMO_REPO, 1)).rejects.toMatchObject({ code: 'logs_expired' });
  });

  it('rejects a malformed runs file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ci-doctor-'));
    mkdirSync(path.join(dir, 'repos', 'a', 'b'), { recursive: true });
    writeFileSync(
      path.join(dir, 'repos', 'a', 'b', 'runs.json'),
      JSON.stringify({ runs: [{ id: 1 }] }),
    );
    await expect(
      new FixtureSource(dir).listRuns({ owner: 'a', repo: 'b' }, { perPage: 1 }),
    ).rejects.toMatchObject({ code: 'bad_response' });
  });
});

describe('TtlCache', () => {
  it('expires entries and evicts the least recently used', () => {
    let now = 0;
    const cache = new TtlCache<string>(
      2,
      Number.POSITIVE_INFINITY,
      () => 1,
      () => now,
    );
    cache.set('a', 'A', 100);
    cache.set('b', 'B', 100);
    expect(cache.get('a')).toBe('A'); // a is now the most recent
    cache.set('c', 'C', 100); // evicts b
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('A');
    now = 100;
    expect(cache.get('a')).toBeUndefined();
  });

  it('keeps the total size under its limit', () => {
    const cache = new TtlCache<string>(100, 10, (v) => v.length);
    cache.set('a', '12345', 1000);
    cache.set('b', '12345', 1000);
    cache.set('c', '123', 1000);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe('12345');
    expect(cache.get('c')).toBe('123');
    cache.set('huge', 'x'.repeat(50), 1000);
    expect(cache.get('huge')).toBeUndefined();
  });
});

describe('CachedSource', () => {
  it('serves repeated reads from memory', async () => {
    const inner = new MemorySource().addRun({ id: 1, conclusion: 'failure' }, [
      [job({ id: 11, name: 'test', conclusion: 'failure' })],
    ]);
    inner.logs.set(11, 'log');
    const cached = new CachedSource(inner);
    for (let i = 0; i < 3; i++) {
      await cached.listRuns(DEMO_REPO, { perPage: 5 });
      await cached.getRun(DEMO_REPO, 1);
      await cached.listJobs(DEMO_REPO, 1, 1);
      await cached.getJobLog(DEMO_REPO, 11);
    }
    expect(inner.calls).toEqual({ listRuns: 1, getRun: 1, listJobs: 1, getJobLog: 1 });
  });

  it('keeps separate entries for different filters and repositories', async () => {
    const inner = new MemorySource().addRun({ id: 1 }, [[job({ name: 'a' })]]);
    const cached = new CachedSource(inner);
    await cached.listRuns(DEMO_REPO, { perPage: 5 });
    await cached.listRuns(DEMO_REPO, { perPage: 5, branch: 'dev' });
    await cached.listRuns({ owner: 'acme', repo: 'other' }, { perPage: 5 });
    expect(inner.calls.listRuns).toBe(3);
  });

  it('does not cache failures', async () => {
    const inner = new MemorySource();
    const cached = new CachedSource(inner);
    await expect(cached.getJobLog(DEMO_REPO, 5)).rejects.toThrow();
    inner.logs.set(5, 'now here');
    expect(await cached.getJobLog(DEMO_REPO, 5)).toBe('now here');
  });
});
