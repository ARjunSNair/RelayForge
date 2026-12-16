import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateApiKey, hashApiKey, isWellFormedApiKey } from './api-keys.js';
import { canonicalJson, fingerprint } from './fingerprint.js';
import { SecretBox, SecretKeyring } from './secret-box.js';
import { generateSigningSecret, signPayload, verifySignature } from './signing.js';

describe('API keys', () => {
  it('generates prefixed keys whose hash, not value, is stored', () => {
    const live = generateApiKey('live');
    expect(live.key).toMatch(/^rf_live_/);
    expect(isWellFormedApiKey(live.key)).toBe(true);
    expect(live.hash).toBe(hashApiKey(live.key));
    expect(live.hash).not.toContain(live.key.slice(8));
    expect(generateApiKey('test').key).toMatch(/^rf_test_/);
  });

  it('rejects malformed keys', () => {
    expect(isWellFormedApiKey('rf_live_short')).toBe(false);
    expect(isWellFormedApiKey(`sk_live_${'a'.repeat(43)}`)).toBe(false);
  });

  it('rejects keys with the wrong length, an unknown mode or surrounding whitespace', () => {
    const { key } = generateApiKey('live');
    expect(isWellFormedApiKey(`${key}a`)).toBe(false);
    expect(isWellFormedApiKey(key.slice(0, -1))).toBe(false);
    expect(isWellFormedApiKey(` ${key}`)).toBe(false);
    expect(isWellFormedApiKey(`${key}\n`)).toBe(false);
    expect(isWellFormedApiKey(`rf_dev_${'a'.repeat(43)}`)).toBe(false);
  });

  it('defaults to a live key and exposes a 16-character display prefix', () => {
    const { key, prefix } = generateApiKey();
    expect(key).toMatch(/^rf_live_/);
    expect(prefix).toBe(key.slice(0, 16));
  });
});

describe('SecretKeyring', () => {
  const k1 = randomBytes(32).toString('base64');
  const k2 = randomBytes(32).toString('base64');

  it('seals with the primary key and records its id', () => {
    const ring = new SecretKeyring('k2', k2, [{ id: 'k1', key: k1 }]);
    const sealed = ring.encrypt('whsec_example');
    expect(sealed.keyId).toBe('k2');
    expect(ring.decrypt(sealed)).toBe('whsec_example');
  });

  it('still opens secrets sealed under a previous key', () => {
    const old = new SecretKeyring('k1', k1).encrypt('whsec_old');
    const ring = new SecretKeyring('k2', k2, SecretKeyring.parsePrevious(`k1:${k1}`));
    expect(ring.decrypt(old)).toBe('whsec_old');
  });

  it('refuses unknown key ids, duplicates and malformed specs', () => {
    const ring = new SecretKeyring('k2', k2);
    expect(() => ring.decrypt({ keyId: 'k1', ciphertext: Buffer.alloc(40) })).toThrow(/Unknown/);
    expect(() => new SecretKeyring('k1', k1, [{ id: 'k1', key: k2 }])).toThrow(/Duplicate/);
    expect(() => new SecretKeyring('bad id', k1)).toThrow(/Invalid/);
    expect(() => SecretKeyring.parsePrevious('nocolon')).toThrow();
    expect(SecretKeyring.parsePrevious(' ')).toEqual([]);
  });

  it('parses several previous keys, trimming whitespace, and reports which ids it holds', () => {
    expect(SecretKeyring.parsePrevious(` k1 : ${k1} , k0:${k2}`)).toEqual([
      { id: 'k1', key: k1 },
      { id: 'k0', key: k2 },
    ]);
    const ring = new SecretKeyring('k2', k2, [{ id: 'k1', key: k1 }]);
    expect(ring.has('k2')).toBe(true);
    expect(ring.has('k1')).toBe(true);
    expect(ring.has('k0')).toBe(false);
  });

  it('rejects a previous-key spec with an empty id', () => {
    expect(() => SecretKeyring.parsePrevious(`:${k1}`)).toThrow(/id:base64key/);
  });
});

describe('SecretBox', () => {
  const box = new SecretBox(randomBytes(32).toString('base64'));

  it('round-trips and uses a fresh IV each time', () => {
    const a = box.encrypt('whsec_example');
    const b = box.encrypt('whsec_example');
    expect(a.equals(b)).toBe(false);
    expect(box.decrypt(a)).toBe('whsec_example');
  });

  it('detects tampering', () => {
    const sealed = box.encrypt('whsec_example');
    sealed[sealed.length - 20]! ^= 0xff;
    expect(() => box.decrypt(sealed)).toThrow();
  });

  it('rejects keys that are not 32 bytes', () => {
    expect(() => new SecretBox(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
    expect(() => new SecretBox('')).toThrow(/32 bytes/);
  });

  it('rejects ciphertext shorter than an IV plus auth tag', () => {
    expect(() => box.decrypt(Buffer.alloc(27))).toThrow(/too short/);
  });

  it('rejects the wrong key', () => {
    const other = new SecretBox(randomBytes(32).toString('base64'));
    expect(() => other.decrypt(box.encrypt('x'))).toThrow();
  });
});

describe('webhook signatures', () => {
  const secret = generateSigningSecret();
  const body = JSON.stringify({ id: 'evt', data: { amount: 4999 } });
  const ts = 1_760_000_000;

  it('matches an independently computed test vector', () => {
    // printf '1700000000.{}' | openssl dgst -sha256 -hmac whsec_test
    expect(signPayload('whsec_test', 1_700_000_000, '{}')).toBe(
      'v1=35495024f4ef3f94e5a93e22221544c4b75e9a42300cd965ab81cb85cd994e91',
    );
  });

  it('verifies a valid signature within tolerance', () => {
    const header = signPayload(secret, ts, body);
    expect(
      verifySignature({
        secret,
        rawBody: body,
        signatureHeader: header,
        timestampHeader: String(ts),
        now: ts + 10,
      }),
    ).toEqual({ ok: true });
  });

  it('accepts any of several signatures (rotation)', () => {
    const header = `v1=${'0'.repeat(64)}, ${signPayload(secret, ts, body)}`;
    expect(
      verifySignature({
        secret,
        rawBody: body,
        signatureHeader: header,
        timestampHeader: String(ts),
        now: ts,
      }).ok,
    ).toBe(true);
  });

  it.each([
    ['tampered body', { rawBody: `${body} `, now: ts }, 'SIGNATURE_MISMATCH'],
    ['stale timestamp', { rawBody: body, now: ts + 301 }, 'TIMESTAMP_OUT_OF_TOLERANCE'],
  ] as const)('rejects %s', (_label, input, reason) => {
    const header = signPayload(secret, ts, body);
    expect(
      verifySignature({ secret, signatureHeader: header, timestampHeader: String(ts), ...input }),
    ).toEqual({
      ok: false,
      reason,
    });
  });

  it('rejects a timestamp too far in the future', () => {
    const header = signPayload(secret, ts, body);
    expect(
      verifySignature({
        secret,
        rawBody: body,
        signatureHeader: header,
        timestampHeader: String(ts),
        now: ts - 301,
      }),
    ).toEqual({ ok: false, reason: 'TIMESTAMP_OUT_OF_TOLERANCE' });
  });

  it('honours a custom tolerance', () => {
    const input = {
      secret,
      rawBody: body,
      signatureHeader: signPayload(secret, ts, body),
      timestampHeader: String(ts),
      now: ts + 60,
    };
    expect(verifySignature({ ...input, toleranceSeconds: 30 }).ok).toBe(false);
    expect(verifySignature({ ...input, toleranceSeconds: 60 }).ok).toBe(true);
  });

  it('accepts a timestamp exactly at the tolerance boundary in both directions', () => {
    const input = {
      secret,
      rawBody: body,
      signatureHeader: signPayload(secret, ts, body),
      timestampHeader: String(ts),
    };
    expect(verifySignature({ ...input, now: ts + 300 }).ok).toBe(true);
    expect(verifySignature({ ...input, now: ts - 300 }).ok).toBe(true);
  });

  it('rejects a signature made with a different secret', () => {
    expect(
      verifySignature({
        secret,
        rawBody: body,
        signatureHeader: signPayload(generateSigningSecret(), ts, body),
        timestampHeader: String(ts),
        now: ts,
      }),
    ).toEqual({ ok: false, reason: 'SIGNATURE_MISMATCH' });
  });

  it('rejects a millisecond timestamp as malformed rather than out of tolerance', () => {
    expect(
      verifySignature({
        secret,
        rawBody: body,
        signatureHeader: signPayload(secret, ts, body),
        timestampHeader: String(ts * 1000),
        now: ts,
      }),
    ).toEqual({ ok: false, reason: 'MALFORMED_HEADER' });
  });

  it('rejects a non-numeric timestamp header as malformed', () => {
    expect(
      verifySignature({
        secret,
        rawBody: body,
        signatureHeader: signPayload(secret, ts, body),
        timestampHeader: '12abc',
        now: ts,
      }),
    ).toEqual({ ok: false, reason: 'MALFORMED_HEADER' });
  });

  it('signs a Buffer body identically to the same string', () => {
    expect(signPayload(secret, ts, Buffer.from(body, 'utf8'))).toBe(signPayload(secret, ts, body));
  });

  it('rejects missing headers', () => {
    expect(
      verifySignature({ secret, rawBody: body, signatureHeader: undefined, timestampHeader: '1' })
        .ok,
    ).toBe(false);
  });
});

describe('fingerprint', () => {
  it('is independent of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}',
    );
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
  });

  it('differs for different values', () => {
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
    expect(fingerprint([1, 2])).not.toBe(fingerprint([2, 1]));
  });

  it('ignores undefined object members so they cannot change an idempotency fingerprint', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(fingerprint({ a: 1, b: undefined })).toBe(fingerprint({ a: 1 }));
  });

  it('serialises undefined array elements as null, like JSON.stringify', () => {
    expect(canonicalJson([undefined, 1])).toBe('[null,1]');
    expect(fingerprint([undefined])).not.toBe(fingerprint([]));
  });

  it('serialises scalars and empty containers', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson('x"y')).toBe('"x\\"y"');
    expect(canonicalJson({})).toBe('{}');
    expect(canonicalJson([])).toBe('[]');
  });
});
