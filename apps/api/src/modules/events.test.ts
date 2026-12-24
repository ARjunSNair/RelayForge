import { describe, expect, it } from 'vitest';
import { PublishBody } from './events.js';

function nested(levels: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let i = 1; i < levels; i++) value = { d: value };
  return value;
}

describe('PublishBody', () => {
  it('accepts data nested exactly 32 levels deep and rejects 33', () => {
    expect(PublishBody.safeParse({ type: 'x', data: nested(32) }).success).toBe(true);
    expect(PublishBody.safeParse({ type: 'x', data: nested(33) }).success).toBe(false);
  });

  it('counts arrays towards the nesting depth', () => {
    let value: unknown = [];
    for (let i = 1; i < 33; i++) value = [value];
    expect(PublishBody.safeParse({ type: 'x', data: { v: value } }).success).toBe(false);
  });

  it('requires dot-separated event type segments', () => {
    for (const type of ['order.created', 'a-b_c.d1', 'x']) {
      expect(PublishBody.safeParse({ type, data: {} }).success, type).toBe(true);
    }
    for (const type of ['', '.a', 'a.', 'a..b', 'a b', 'a/b']) {
      expect(PublishBody.safeParse({ type, data: {} }).success, type).toBe(false);
    }
  });

  it('rejects unknown fields and empty endpointIds', () => {
    expect(PublishBody.safeParse({ type: 'x', data: {}, extra: 1 }).success).toBe(false);
    expect(PublishBody.safeParse({ type: 'x', data: {}, endpointIds: [] }).success).toBe(false);
  });

  it('limits endpointIds to 20 UUIDs and rejects non-UUID values', () => {
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(PublishBody.safeParse({ type: 'x', data: {}, endpointIds: ids(20) }).success).toBe(true);
    expect(PublishBody.safeParse({ type: 'x', data: {}, endpointIds: ids(21) }).success).toBe(
      false,
    );
    expect(PublishBody.safeParse({ type: 'x', data: {}, endpointIds: ['nope'] }).success).toBe(
      false,
    );
  });

  it('requires data to be a JSON object, not an array or scalar', () => {
    for (const data of [[], 'text', 1, null]) {
      expect(PublishBody.safeParse({ type: 'x', data }).success, JSON.stringify(data)).toBe(false);
    }
  });
});
