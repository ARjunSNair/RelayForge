import { randomBytes } from 'node:crypto';
import { DELIVERY_REQUESTED } from '@relayforge/contracts';
import type { Pool } from '@relayforge/database';
import type { ReceivedMessage } from '@relayforge/messaging';
import { createLogger } from '@relayforge/observability';
import { SecretKeyring, signPayload } from '@relayforge/security';
import { describe, expect, it, vi } from 'vitest';
import { DeliveryProcessor, type FairnessSettings } from './processor.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const keyring = new SecretKeyring('k1', randomBytes(32).toString('base64'));

const ids = {
  version: 1,
  deliveryId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  eventId: '33333333-3333-4333-8333-333333333333',
  attempt: 1,
};

function message(over: Partial<ReceivedMessage> = {}): ReceivedMessage {
  return {
    messageId: 'm1',
    subject: DELIVERY_REQUESTED,
    body: ids,
    deliveryCount: 1,
    ...over,
  };
}

const fairness: FairnessSettings = {
  endpointDefaultConcurrency: 2,
  tenantMaxConcurrency: 10,
  deferMs: 1_000,
  failureThreshold: 3,
  suspensionMs: 60_000,
};

interface Fake {
  /** Candidate row for the first claim SELECT (undefined: no queued delivery). */
  candidate?: Record<string, unknown>;
  /** In-flight counts returned by the fairness query. */
  inflight?: { endpoint: number; tenant: number };
  /** Row returned by the follow-up status lookup when the claim fails. */
  current?: Record<string, unknown>;
  /** Overrides for the claimed delivery row. */
  delivery?: Record<string, unknown>;
}

/** A pool that answers the processor's queries by matching on SQL text. */
function setup(fake: Fake, post = vi.fn()) {
  const writes: Array<{ sql: string; params?: unknown[] }> = [];
  const delivery = {
    id: ids.deliveryId,
    endpoint_id: 'ep-1',
    event_type: 'order.created',
    payload: { a: 1 },
    event_created_at: new Date(1_000_000),
    event_traceparent: null,
    url: 'https://hooks.example.com/in',
    endpoint_status: 'active',
    signing_secret_ciphertext: keyring.encrypt('whsec_test').ciphertext,
    signing_secret_key_id: 'k1',
    previous_signing_secret_ciphertext: null,
    previous_signing_secret_key_id: null,
    ...fake.delivery,
  };
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)/.test(sql) || sql.includes('pg_advisory')) return { rows: [] };
    if (sql.includes('SELECT d.endpoint_id'))
      return { rows: fake.candidate ? [fake.candidate] : [] };
    if (sql.includes('count(*) FILTER'))
      return { rows: [fake.inflight ?? { endpoint: 0, tenant: 0 }] };
    if (sql.includes('WITH claimed')) return { rows: fake.candidate ? [delivery] : [] };
    if (sql.includes('locked_until > now() AS locked'))
      return { rows: fake.current ? [fake.current] : [] };
    writes.push({ sql, params });
    return { rows: [], rowCount: 1 };
  });
  const client = { query, release: vi.fn() };
  const pool = { connect: async () => client, query } as unknown as Pool;
  const processor = new DeliveryProcessor({
    pool,
    keyring,
    http: { post },
    logger,
    retry: { maxAttempts: 5, maxEventAgeMs: 3_600_000, baseDelayMs: 1_000, maxDelayMs: 60_000 },
    leaseMs: 30_000,
    allowInsecureDestinations: false,
    fairness,
    now: () => 2_000_000,
    random: () => 0,
  });
  return { processor, writes, post };
}

const candidate = {
  endpoint_id: 'ep-1',
  max_concurrency: null,
  consecutive_failures: 0,
  suppressed_until: null,
  suppressed: false,
};

describe('DeliveryProcessor.handle', () => {
  it('dead-letters a message with the wrong subject or an invalid body', async () => {
    const { processor } = setup({});
    await expect(processor.handle(message({ subject: 'other' }))).resolves.toEqual({
      action: 'dead_letter',
      reason: 'INVALID_MESSAGE',
    });
    await expect(processor.handle(message({ body: { version: 1 } }))).resolves.toEqual({
      action: 'dead_letter',
      reason: 'INVALID_MESSAGE',
    });
  });

  it('settles an unclaimable delivery by why it could not be claimed', async () => {
    const missing = setup({});
    await expect(missing.processor.handle(message())).resolves.toEqual({
      action: 'dead_letter',
      reason: 'INVALID_MESSAGE',
    });

    const busy = setup({ current: { status: 'in_progress', attempt_count: 1, locked: true } });
    await expect(busy.processor.handle(message())).resolves.toEqual({
      action: 'abandon',
      delayMs: 5_000,
    });

    // Lease already expired, so the duplicate is stale rather than busy.
    const expired = setup({ current: { status: 'in_progress', attempt_count: 1, locked: false } });
    await expect(expired.processor.handle(message())).resolves.toEqual({ action: 'complete' });

    const done = setup({ current: { status: 'succeeded', attempt_count: 1, locked: null } });
    await expect(done.processor.handle(message())).resolves.toEqual({ action: 'complete' });
    expect(done.post).not.toHaveBeenCalled();
  });

  it('defers without calling the endpoint when it is suspended or at its concurrency cap', async () => {
    const suspended = setup({
      candidate: { ...candidate, suppressed: true, suppressed_until: new Date(5_000_000) },
    });
    await expect(suspended.processor.handle(message())).resolves.toEqual({ action: 'complete' });
    expect(suspended.writes).toHaveLength(1);
    expect(suspended.writes[0]!.sql).toContain("status = 'retry_scheduled'");
    // Suspension end plus 1s of jitter (random() = 0 gives the minimum).
    expect(suspended.writes[0]!.params![4]).toEqual(new Date(5_001_000));
    expect(suspended.post).not.toHaveBeenCalled();

    const capped = setup({ candidate, inflight: { endpoint: 2, tenant: 2 } });
    await capped.processor.handle(message());
    expect(capped.writes[0]!.params![4]).toEqual(new Date(2_001_000));
    expect(capped.post).not.toHaveBeenCalled();

    // A half-open breaker lets only one probe through.
    const halfOpen = setup({
      candidate: { ...candidate, consecutive_failures: 3 },
      inflight: { endpoint: 1, tenant: 1 },
    });
    await halfOpen.processor.handle(message());
    expect(halfOpen.writes[0]!.sql).toContain("status = 'retry_scheduled'");
    expect(halfOpen.post).not.toHaveBeenCalled();

    const tenantCapped = setup({ candidate, inflight: { endpoint: 0, tenant: 10 } });
    await tenantCapped.processor.handle(message());
    expect(tenantCapped.writes[0]!.sql).toContain("status = 'retry_scheduled'");
    expect(tenantCapped.post).not.toHaveBeenCalled();
  });

  it('posts a signed body, persists the attempt and marks the delivery succeeded', async () => {
    const post = vi.fn().mockResolvedValue({ kind: 'response', status: 200, durationMs: 12 });
    const { processor, writes } = setup({ candidate }, post);
    await expect(processor.handle(message())).resolves.toEqual({ action: 'complete' });

    expect(post).toHaveBeenCalledOnce();
    const [url, headers, body] = post.mock.calls[0] as [URL, Record<string, string>, string];
    expect(url.href).toBe('https://hooks.example.com/in');
    expect(JSON.parse(body)).toEqual({
      id: ids.eventId,
      type: 'order.created',
      createdAt: new Date(1_000_000).toISOString(),
      data: { a: 1 },
    });
    expect(headers['relayforge-delivery-id']).toBe(ids.deliveryId);
    expect(headers['relayforge-attempt']).toBe('1');
    expect(headers['relayforge-signature']).toBe(signPayload('whsec_test', 2_000, body));

    const attemptInsert = writes.find((w) => w.sql.includes('INSERT INTO delivery_attempts'));
    expect(attemptInsert!.params).toEqual(
      expect.arrayContaining([ids.tenantId, ids.deliveryId, 1, 200, 12, 'succeeded']),
    );
    const update = writes.find((w) => w.sql.includes('UPDATE deliveries'));
    expect(update!.params![3]).toBe('succeeded');
  });

  it('dead-letters an expired event and cancels for a disabled endpoint without posting', async () => {
    const expired = setup({ candidate, delivery: { event_created_at: new Date(-4_000_000) } });
    await expired.processor.handle(message());
    expect(expired.post).not.toHaveBeenCalled();
    const expiredUpdate = expired.writes.find((w) => w.sql.includes('UPDATE deliveries'));
    expect(expiredUpdate!.params!.slice(3)).toEqual(['dead_lettered', null, 'EVENT_EXPIRED']);
    expect(expired.writes.some((w) => w.sql.includes('INSERT INTO delivery_attempts'))).toBe(false);

    const disabled = setup({ candidate, delivery: { endpoint_status: 'disabled' } });
    await disabled.processor.handle(message());
    expect(disabled.post).not.toHaveBeenCalled();
    const disabledUpdate = disabled.writes.find((w) => w.sql.includes('UPDATE deliveries'));
    expect(disabledUpdate!.params![3]).toBe('cancelled');
  });

  it('blocks a destination that fails the URL policy', async () => {
    const { processor, post, writes } = setup({
      candidate,
      delivery: { url: 'http://127.0.0.1/hook' },
    });
    await processor.handle(message());
    expect(post).not.toHaveBeenCalled();
    const insert = writes.find((w) => w.sql.includes('INSERT INTO delivery_attempts'));
    expect(insert!.params).toContain('DESTINATION_BLOCKED');
  });
});
