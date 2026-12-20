import type { Pool } from '@relayforge/database';
import { describe, expect, it, vi } from 'vitest';
import { hashApiKey, isWellFormedApiKey } from '@relayforge/security';
import { SCOPES } from './auth.js';
import { createApiKey, createTenantWithApiKey } from './tenants.js';

// Scope validation runs before any query, so a pool that must never be touched is enough.
function untouchedPool() {
  const connect = vi.fn();
  const query = vi.fn();
  return { pool: { connect, query } as unknown as Pool, connect, query };
}

describe('administrative provisioning scope validation', () => {
  it('rejects unknown scopes when creating a tenant, before touching the database', async () => {
    const { pool, connect, query } = untouchedPool();
    await expect(
      createTenantWithApiKey(pool, 'acme', { scopes: ['events:write', 'nope'] }),
    ).rejects.toThrow('Unknown scopes: nope');
    expect(connect).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects unknown scopes when creating a key for an existing tenant', async () => {
    const { pool, query } = untouchedPool();
    await expect(createApiKey(pool, 'tenant-id', { scopes: ['a', 'b'] })).rejects.toThrow(
      'Unknown scopes: a, b',
    );
    expect(query).not.toHaveBeenCalled();
  });
});

describe('createApiKey', () => {
  it('stores only the hash and prefix, and defaults to every scope with a null name', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: 'key-1' }] });
    const pool = { query } as unknown as Pool;

    const result = await createApiKey(pool, 'tenant-1', { mode: 'test' });

    expect(result.apiKeyId).toBe('key-1');
    expect(result.scopes).toEqual(SCOPES);
    expect(isWellFormedApiKey(result.apiKey)).toBe(true);
    expect(result.apiKey.startsWith('rf_test_')).toBe(true);

    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO api_keys');
    expect(params).toEqual([
      'tenant-1',
      null,
      result.apiKey.slice(0, 16),
      hashApiKey(result.apiKey),
      SCOPES,
    ]);
    expect(params).not.toContain(result.apiKey);
  });

  it('records the given name and restricted scopes', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: 'key-2' }] });
    const pool = { query } as unknown as Pool;

    const result = await createApiKey(pool, 'tenant-1', {
      name: 'ci',
      scopes: ['events:write'],
    });

    expect(result.scopes).toEqual(['events:write']);
    const params = query.mock.calls[0]![1] as unknown[];
    expect(params[1]).toBe('ci');
    expect(params[4]).toEqual(['events:write']);
  });
});
