import { afterEach, describe, expect, it } from 'vitest';
import {
  BODY_REDACTION_ENV,
  bodyRedactionFields,
  parseRedactFields,
  redactBody,
  REDACTED,
  SUGGESTED_BODY_REDACT_FIELDS,
  WITHHELD,
} from '../redact-body';

const suggested = parseRedactFields('recommended');

afterEach(() => {
  delete process.env[BODY_REDACTION_ENV];
});

describe('parseRedactFields', () => {
  it('returns an empty set for unset/empty/whitespace input — redaction is OFF by default', () => {
    expect(parseRedactFields(undefined).size).toBe(0);
    expect(parseRedactFields('').size).toBe(0);
    expect(parseRedactFields('   ').size).toBe(0);
    expect(parseRedactFields(',, ,').size).toBe(0);
  });

  it('splits on commas, trims, lowercases, and drops empties', () => {
    expect(parseRedactFields(' Password , newPassword,,TOKEN ')).toEqual(
      new Set(['password', 'newpassword', 'token']),
    );
  });

  it('expands the literal token `recommended` to the suggested list', () => {
    expect(parseRedactFields('recommended')).toEqual(
      new Set(SUGGESTED_BODY_REDACT_FIELDS.map((f) => f.toLowerCase())),
    );
  });

  it('lets `recommended` be combined with extra field names', () => {
    const fields = parseRedactFields('recommended,ssn');
    expect(fields.has('password')).toBe(true);
    expect(fields.has('ssn')).toBe(true);
  });
});

describe('bodyRedactionFields (env wiring)', () => {
  it('is empty when the env var is unset — verbatim capture stays the default', () => {
    delete process.env[BODY_REDACTION_ENV];
    expect(bodyRedactionFields().size).toBe(0);
  });

  it('picks up a changed env var without a process restart', () => {
    process.env[BODY_REDACTION_ENV] = 'password';
    expect(bodyRedactionFields()).toEqual(new Set(['password']));
    process.env[BODY_REDACTION_ENV] = 'otp,code';
    expect(bodyRedactionFields()).toEqual(new Set(['otp', 'code']));
  });
});

describe('redactBody — off by default', () => {
  it('returns the body byte-identical when no fields are configured', () => {
    const body = '{"email":"a@b.com","password":"hunter2"}';
    expect(redactBody(body, new Set(), 'application/json')).toBe(body);
  });

  it('passes undefined/empty bodies through', () => {
    expect(redactBody(undefined, suggested, 'application/json')).toBeUndefined();
    expect(redactBody('', suggested, 'application/json')).toBe('');
  });
});

describe('redactBody — JSON bodies', () => {
  it('replaces a top-level password value and leaves everything else intact', () => {
    const out = redactBody(
      '{"email":"a@b.com","password":"hunter2"}',
      suggested,
      'application/json',
    );
    expect(out).not.toContain('hunter2');
    expect(JSON.parse(out as string)).toEqual({ email: 'a@b.com', password: REDACTED });
  });

  it('matches field names case-insensitively', () => {
    const out = redactBody('{"PassWord":"hunter2"}', suggested, 'application/json');
    expect(out).not.toContain('hunter2');
  });

  it('redacts nested and array-nested occurrences', () => {
    const out = redactBody(
      '{"user":{"name":"ada","password":"hunter2"},"tokens":[{"token":"eyJabc"}]}',
      suggested,
      'application/json',
    );
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('eyJabc');
    expect(JSON.parse(out as string)).toEqual({
      user: { name: 'ada', password: REDACTED },
      tokens: [{ token: REDACTED }],
    });
  });

  it('redacts non-string values too (numbers, objects, null)', () => {
    const out = redactBody(
      '{"otp":123456,"secret":{"nested":"x"},"code":null}',
      suggested,
      'application/json',
    );
    expect(JSON.parse(out as string)).toEqual({
      otp: REDACTED,
      secret: REDACTED,
      code: REDACTED,
    });
  });

  it('returns the ORIGINAL string untouched when nothing matched (fidelity)', () => {
    // Pretty-printed on purpose: a no-op must not reformat the developer's body.
    const body = '{\n  "email": "a@b.com",\n  "note": "hello"\n}';
    expect(redactBody(body, suggested, 'application/json')).toBe(body);
  });

  it('does not treat a field name appearing in ordinary prose as a secret', () => {
    const body = '{"message":"your password was changed"}';
    expect(redactBody(body, suggested, 'application/json')).toBe(body);
  });
});

describe('redactBody — form-encoded bodies', () => {
  it('redacts a form-encoded password', () => {
    const out = redactBody(
      'email=a%40b.com&password=hunter2',
      suggested,
      'application/x-www-form-urlencoded',
    );
    expect(out).not.toContain('hunter2');
    const parsed = new URLSearchParams(out as string);
    expect(parsed.get('email')).toBe('a@b.com');
    expect(parsed.get('password')).toBe(REDACTED);
  });

  it('returns the original string untouched when nothing matched', () => {
    const body = 'email=a%40b.com&remember=1';
    expect(redactBody(body, suggested, 'application/x-www-form-urlencoded')).toBe(body);
  });
});

describe('redactBody — bodies we cannot parse', () => {
  const MULTIPART =
    '------x\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n------x--';

  it('withholds the WHOLE body rather than leaking a secret it cannot locate', () => {
    const out = redactBody(MULTIPART, suggested, 'multipart/form-data; boundary=----x');
    expect(out).not.toContain('hunter2');
    expect(out).toBe(WITHHELD);
  });

  it('leaves an unparseable body alone when no configured field name appears in it', () => {
    const body = '------x\r\nContent-Disposition: form-data; name="avatar"\r\n\r\nbytes\r\n------x--';
    expect(redactBody(body, suggested, 'multipart/form-data; boundary=----x')).toBe(body);
  });

  it('withholds a TRUNCATED json body that can no longer be parsed', () => {
    // The 16KB cap can sever a JSON body mid-value; the safe direction is to withhold.
    const out = redactBody('{"email":"a@b.com","password":"hunt', suggested, 'application/json');
    expect(out).toBe(WITHHELD);
  });

  it('is a no-op on unparseable bodies when redaction is off', () => {
    expect(redactBody(MULTIPART, new Set(), 'multipart/form-data')).toBe(MULTIPART);
  });
});
