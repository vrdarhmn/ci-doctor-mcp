import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { beforeAll, describe, expect, it } from 'vitest';
import { VERSION } from '../src/version.js';
import { ROOT } from './helpers.js';

const run = promisify(execFile);
const CLI = path.join(ROOT, 'dist', 'cli.js');

describe('package', () => {
  it('reports the version from package.json', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });
});

// These run the built program, as a user would. `npm test` builds first (see "pretest").
describe('command line', () => {
  beforeAll(() => {
    if (!existsSync(CLI)) throw new Error('dist/cli.js is missing: run "npm run build" first.');
  });

  it('prints help and the version', async () => {
    expect((await run('node', [CLI, '--help'])).stdout).toContain('diagnose-log');
    expect((await run('node', [CLI, '--version'])).stdout.trim()).toBe(VERSION);
  });

  it('diagnoses a saved log file as JSON', async () => {
    const { stdout } = await run('node', [
      CLI,
      'diagnose-log',
      path.join(ROOT, 'evals', 'cases', 'mypy.log'),
    ]);
    expect(JSON.parse(stdout)).toMatchObject({ category: 'type_error', tool: 'mypy' });
  });

  it('exits with an error for an unknown command', async () => {
    await expect(run('node', [CLI, 'nope'])).rejects.toMatchObject({ code: 2 });
  });

  it.each([
    ['the 2026-07-28 protocol', true],
    ['older clients', false],
  ])('serves the demo over stdio to %s', async (_name, pin) => {
    const client = new Client(
      { name: 'test', version: '0' },
      pin ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
    );
    await client.connect(
      new StdioClientTransport({ command: 'node', args: [CLI, 'demo'], stderr: 'pipe' }),
    );
    try {
      const result = await client.callTool({
        name: 'diagnose_run',
        arguments: { repo: 'acme/shop-api', runId: 9005 },
      });
      const data = result.structuredContent as {
        failedJobs: { diagnosis: { category: string; tool: string } }[];
      };
      expect(data.failedJobs[0]?.diagnosis).toMatchObject({
        category: 'dependency_install',
        tool: 'npm',
      });
    } finally {
      await client.close();
    }
  });
});
