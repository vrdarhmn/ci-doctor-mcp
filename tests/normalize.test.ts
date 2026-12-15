import { describe, expect, it } from 'vitest';
import { normalizeLog, sectionAt } from '../src/logs/normalize.js';

describe('normalizeLog', () => {
  it('strips the byte order mark, timestamps and colour codes', () => {
    const raw =
      '﻿2026-11-03T09:14:02.1234567Z \u001b[31mFAIL\u001b[0m src/cart.test.js\r\n2026-11-03T09:14:02.2Z done\n';
    expect(normalizeLog(raw).lines).toEqual(['FAIL src/cart.test.js', 'done']);
  });

  it('removes OSC hyperlinks', () => {
    const raw = '\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007 text';
    expect(normalizeLog(raw).lines).toEqual(['link text']);
  });

  it('splits the log into step sections at top-level groups only', () => {
    const { lines, sections } = normalizeLog(
      [
        '##[group]Set up job',
        'runner',
        '##[endgroup]',
        '##[group]Run npm test',
        '##[group]nested',
        '##[endgroup]',
        '##[endgroup]',
        'FAIL x',
        '##[error]Process completed with exit code 1.',
      ].join('\n'),
    );
    expect(sections.map((s) => s.title)).toEqual(['Set up job', 'Run npm test']);
    expect(sectionAt(sections, lines.indexOf('FAIL x'))?.title).toBe('Run npm test');
    expect(sections[1]?.end).toBe(lines.length);
  });

  it('handles an empty log', () => {
    expect(normalizeLog('')).toEqual({ lines: [], sections: [] });
  });
});
