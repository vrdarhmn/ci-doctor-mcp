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

describe('redactLine: more token formats', () => {
  // Built from pieces so the repository holds no string a secret scanner would flag.
  const key = (prefix: string, body: string) => prefix + body;
  it.each([
    [
      'a Stripe live key',
      `charge failed for ${key('sk_' + 'live_', '51HqLyjWDarjtT1zdp7dcXYZabc')}`,
    ],
    ['a Stripe restricted key', `using ${key('rk_' + 'live_', '51HqLyjWDarjtT1zdp7dcXYZab')}`],
    ['a Stripe webhook secret', `STRIPE_WH=${key('wh' + 'sec_', 'abcdefghijklmnopqrstuvwxyz12')}`],
    ['a Google API key', `maps key ${key('AI' + 'za', 'SyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY')}`],
    [
      'a Hugging Face token',
      `pushing with ${key('hf' + '_', 'abcdefghijklmnopqrstuvwxyzABCDEFGH')}`,
    ],
    [
      'a PyPI token',
      `twine upload -p ${key('pypi-' + 'Ag', 'EIcHlwaS5vcmcCJGE0ZjVkZjEyLWFiY2QtNDU2Ny1hYmNkLTEyMzQ1Njc4OTBhYgACKlsz')}`,
    ],
    [
      'a Docker Hub token',
      `login with ${key('dckr_' + 'pat_', '2b3e36beeb386dfdaacb9b46004ccb7c')}`,
    ],
    ['a Shopify token', `shop ${key('shp' + 'at_', '0123456789abcdef0123456789abcdef')}`],
    [
      'a SendGrid key',
      `mail ${key('S' + 'G.', 'ngeVfQFYQlKU0ufo8x5d1A.TwL2iGABf9DHoTf-09kqeF8tAmbi')}`,
    ],
    [
      'a Slack webhook',
      `POST ${key('https://hooks.slack.com/' + 'services/', 'T00000000/B00000000/XXXXXXXXXXXXXXXX')}`,
    ],
    [
      'a Discord webhook',
      `POST ${key('https://discord.com/api/' + 'webhooks/', '123456789012345678/abcDEF_ghi-JKL')}`,
    ],
  ])('removes %s', (_name, line) => {
    const out = redactLine(line);
    expect(out).toContain(REDACTED);
    expect(out).not.toMatch(
      /51HqLy|abcdefghijklmnop|SyD-9t|EIcHlw|2b3e36|0123456789abcdef|ngeVfQ|XXXXXXXX|abcDEF/,
    );
  });

  it('leaves identifiers that only share a prefix alone', () => {
    for (const line of [
      'loading hf_model_name from config',
      'call sk_live_mode() to switch',
      'SG.render() took 12ms',
      'see https://hooks.slack.com/ for setup',
    ]) {
      expect(redactLine(line)).toBe(line);
    }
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
