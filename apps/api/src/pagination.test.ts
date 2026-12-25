import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from './pagination.js';

describe('cursor', () => {
  it('round-trips with microsecond precision intact', () => {
    const cursor = {
      createdAt: '2026-10-21 12:00:00.123456+00',
      id: '0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e',
    };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each([
    '2026-10-21 12:00:00.5+05:30',
    '2026-02-28T23:59:59Z',
    '2028-02-29 00:00:00-0800',
    '2026-10-21 12:00:00+15:59',
  ])('accepts timestamp %s', (createdAt) => {
    const cursor = { createdAt, id: '0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e' };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each([
    '',
    'not-base64!',
    Buffer.from('{"a":1}').toString('base64url'),
    Buffer.from('["x","y"]').toString('base64url'),
    // passes Date.parse but PostgreSQL would reject the timestamptz cast
    Buffer.from('["Tue Nov 05 2026","0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e"]').toString('base64url'),
    // well-formed shape, but PostgreSQL rejects a non-existent day or an out-of-range offset
    Buffer.from('["2026-02-31 12:00:00+00","0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e"]').toString(
      'base64url',
    ),
    Buffer.from('["2026-10-21 12:00:00+99","0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e"]').toString(
      'base64url',
    ),
    // the UTC offset limit is +/-15:59, and Feb 29 only exists in leap years
    Buffer.from('["2026-10-21 12:00:00+16","0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e"]').toString(
      'base64url',
    ),
    Buffer.from('["2026-10-21 12:00:00+05:60","0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e"]').toString(
      'base64url',
    ),
    Buffer.from('["2027-02-29 12:00:00+00","0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e"]').toString(
      'base64url',
    ),
    Buffer.from('["2026-10-21 25:00:00+00","0b6f1f0e-3f2a-4c43-9d0a-1f5a2b3c4d5e"]').toString(
      'base64url',
    ),
    // 36 characters of the right alphabet, but not a UUID
    Buffer.from(`["2026-10-21 12:00:00+00","${'-'.repeat(36)}"]`).toString('base64url'),
  ])('rejects %j', (raw) => {
    expect(() => decodeCursor(raw)).toThrow(/cursor is invalid/);
  });
});
