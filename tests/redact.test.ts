import { describe, expect, it } from 'vitest';
import { REDACTED, redactLine, redactLines } from '../src/redact.js';
import { FAKE } from './helpers.js';

describe('redactLine', () => {
  it.each([
    ['a GitHub token', `using ${FAKE.githubToken} for the API`],
    ['an Anthropic key', `ANTHROPIC=${FAKE.anthropicKey}`],
    ['an AWS key id', `aws key ${FAKE.awsKeyId} loaded`],
    ['a JWT', `token: ${FAKE.jwt}`],
  ])('removes %s', (_name, line) => {
    const out = redactLine(line);
    expect(out).toContain(REDACTED);
    expect(out).not.toMatch(/Ab3Ab3|x9Yx9Y|Q3EGRZ7B|dozjgNry/);
  });

  it('keeps the scheme of an Authorization header and hides the value', () => {
    expect(redactLine('Authorization: Bearer abc123def456')).toBe(
      `Authorization: Bearer ${REDACTED}`,
    );
  });

  it('hides credential-looking values after a key name', () => {
    expect(redactLine('DB_PASSWORD=hunter2abc')).toBe(`DB_PASSWORD=${REDACTED}`);
    expect(redactLine('api_key: "a1b2c3d4e5"')).toBe(`api_key: "${REDACTED}"`);
  });

  it('leaves type annotations and masked values alone', () => {
    const typed = 'src/auth.py:12: error: Argument "token: Optional[str]" is wrong';
    expect(redactLine(typed)).toBe(typed);
    expect(redactLine('GITHUB_TOKEN: ***')).toBe('GITHUB_TOKEN: ***');
  });

  it('hides the password in a connection string', () => {
    expect(redactLine('connecting to postgres://shop:s3cretpw@db:5432/shop')).toBe(
      `connecting to postgres://shop:${REDACTED}@db:5432/shop`,
    );
  });

  it('leaves ordinary log lines unchanged', () => {
    const line = 'FAILED tests/test_cart.py::test_total_with_discount - assert 2400 == 2160';
    expect(redactLine(line)).toBe(line);
  });
});

describe('redactLines', () => {
  it('drops every line of a private key and keeps the line count', () => {
    const lines = [
      'before',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA',
      'abcdef',
      '-----END RSA PRIVATE KEY-----',
      'after',
    ];
    const out = redactLines(lines);
    expect(out).toHaveLength(lines.length);
    expect(out).toEqual(['before', REDACTED, REDACTED, REDACTED, REDACTED, 'after']);
  });
});
