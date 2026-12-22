import { describe, expect, it } from 'vitest';
import { loadApiConfig, loadPublisherConfig, loadWorkerConfig } from './index.js';

const key = Buffer.alloc(32, 1).toString('base64');
const base = { DATABASE_URL: 'postgresql://localhost/db', SIGNING_SECRET_ENCRYPTION_KEY: key };

describe('config', () => {
  it('applies defaults', () => {
    const config = loadApiConfig(base);
    expect(config.PORT).toBe(3000);
    expect(config.QUEUE_TRANSPORT).toBe('postgres');
    expect(config.ALLOW_INSECURE_DESTINATIONS).toBe(false);
  });

  it('rejects a malformed encryption key without echoing it', () => {
    expect(() => loadApiConfig({ ...base, SIGNING_SECRET_ENCRYPTION_KEY: 'c2VjcmV0' })).toThrow(
      /SIGNING_SECRET_ENCRYPTION_KEY: must be a base64-encoded 32-byte key/,
    );
    expect(() => loadApiConfig({ ...base, SIGNING_SECRET_ENCRYPTION_KEY: 'c2VjcmV0' })).not.toThrow(
      /c2VjcmV0/,
    );
  });

  it('refuses insecure destinations in production', () => {
    expect(() =>
      loadWorkerConfig({ ...base, NODE_ENV: 'production', ALLOW_INSECURE_DESTINATIONS: 'true' }),
    ).toThrow(/cannot be enabled in production/);
  });

  it('requires Service Bus settings when that transport is selected', () => {
    expect(() => loadWorkerConfig({ ...base, QUEUE_TRANSPORT: 'servicebus' })).toThrow(
      /SERVICE_BUS_NAMESPACE/,
    );
    expect(
      loadWorkerConfig({
        ...base,
        QUEUE_TRANSPORT: 'servicebus',
        SERVICE_BUS_NAMESPACE: 'x.servicebus.windows.net',
      }).QUEUE_TRANSPORT,
    ).toBe('servicebus');
  });

  it('accepts previous encryption keys and validates their format', () => {
    const other = Buffer.alloc(32, 2).toString('base64');
    const config = loadWorkerConfig({
      ...base,
      SIGNING_SECRET_ENCRYPTION_KEY_ID: 'k2',
      SIGNING_SECRET_PREVIOUS_KEYS: `k1:${other}`,
    });
    expect(config.SIGNING_SECRET_ENCRYPTION_KEY_ID).toBe('k2');
    expect(loadApiConfig(base).SIGNING_SECRET_ENCRYPTION_KEY_ID).toBe('k1');
    expect(() => loadApiConfig({ ...base, SIGNING_SECRET_PREVIOUS_KEYS: 'k1:short' })).toThrow(
      /SIGNING_SECRET_PREVIOUS_KEYS/,
    );
    expect(() => loadApiConfig({ ...base, SIGNING_SECRET_PREVIOUS_KEYS: other })).toThrow(
      /SIGNING_SECRET_PREVIOUS_KEYS/,
    );
  });

  it('rejects previous keys that reuse the primary or another previous key id', () => {
    const other = Buffer.alloc(32, 2).toString('base64');
    const third = Buffer.alloc(32, 3).toString('base64');
    expect(() => loadApiConfig({ ...base, SIGNING_SECRET_PREVIOUS_KEYS: `k1:${other}` })).toThrow(
      /must not reuse an encryption key id/,
    );
    expect(() =>
      loadWorkerConfig({
        ...base,
        SIGNING_SECRET_PREVIOUS_KEYS: `k0:${other}, k0:${third}`,
      }),
    ).toThrow(/must not reuse an encryption key id/);
    expect(
      loadWorkerConfig({ ...base, SIGNING_SECRET_PREVIOUS_KEYS: `k0:${other},k9:${third}` })
        .SIGNING_SECRET_PREVIOUS_KEYS,
    ).toBeDefined();
  });

  it('treats empty optional settings as unset', () => {
    const config = loadWorkerConfig({ ...base, METRICS_TOKEN: '', METRICS_PORT: '' });
    expect(config.METRICS_TOKEN).toBeUndefined();
    expect(config.METRICS_PORT).toBeUndefined();
    expect(() => loadWorkerConfig({ ...base, METRICS_TOKEN: 'short' })).toThrow(/METRICS_TOKEN/);
  });

  it('parses booleans and numbers from strings', () => {
    expect(
      loadApiConfig({ ...base, ALLOW_INSECURE_DESTINATIONS: '1' }).ALLOW_INSECURE_DESTINATIONS,
    ).toBe(true);
    expect(loadApiConfig({ ...base, PORT: '8080' }).PORT).toBe(8080);
    expect(() => loadApiConfig({ ...base, ALLOW_INSECURE_DESTINATIONS: 'yes' })).toThrow(
      /ALLOW_INSECURE_DESTINATIONS/,
    );
  });

  it('rejects non-positive or fractional numeric settings', () => {
    expect(() => loadApiConfig({ ...base, PORT: '0' })).toThrow(/PORT/);
    expect(() => loadApiConfig({ ...base, PORT: '70000' })).toThrow(/PORT/);
    expect(() => loadApiConfig({ ...base, RATE_LIMIT_MAX: '1.5' })).toThrow(/RATE_LIMIT_MAX/);
    expect(() => loadWorkerConfig({ ...base, METRICS_PORT: '70000' })).toThrow(/METRICS_PORT/);
  });

  it('allows the circuit breaker to be disabled with a zero threshold', () => {
    expect(
      loadWorkerConfig({ ...base, ENDPOINT_FAILURE_THRESHOLD: '0' }).ENDPOINT_FAILURE_THRESHOLD,
    ).toBe(0);
    expect(() => loadWorkerConfig({ ...base, ENDPOINT_FAILURE_THRESHOLD: '-1' })).toThrow(
      /ENDPOINT_FAILURE_THRESHOLD/,
    );
  });

  it('rejects a retry base delay above the retry cap', () => {
    expect(() =>
      loadWorkerConfig({ ...base, RETRY_BASE_DELAY_MS: '5000', RETRY_MAX_DELAY_MS: '1000' }),
    ).toThrow(/RETRY_BASE_DELAY_MS must not exceed RETRY_MAX_DELAY_MS/);
    expect(
      loadWorkerConfig({ ...base, RETRY_BASE_DELAY_MS: '1000', RETRY_MAX_DELAY_MS: '1000' })
        .RETRY_MAX_DELAY_MS,
    ).toBe(1000);
  });

  it('requires a metrics token of at least 16 characters and a valid enum for the rate limit store', () => {
    expect(() => loadApiConfig({ ...base, METRICS_TOKEN: 'too-short' })).toThrow(/METRICS_TOKEN/);
    expect(loadApiConfig({ ...base, METRICS_TOKEN: 'x'.repeat(16) }).METRICS_TOKEN).toBe(
      'x'.repeat(16),
    );
    expect(loadApiConfig(base).RATE_LIMIT_STORE).toBe('postgres');
    expect(() => loadApiConfig({ ...base, RATE_LIMIT_STORE: 'redis' })).toThrow(/RATE_LIMIT_STORE/);
  });

  it('loads publisher config without an encryption key and applies retention defaults', () => {
    const config = loadPublisherConfig({ DATABASE_URL: base.DATABASE_URL });
    expect(config.RETENTION_EVENT_DAYS).toBe(30);
    expect(config.RETENTION_BATCH_SIZE).toBe(500);
    expect(config.METRICS_PORT).toBeUndefined();
  });

  it('applies the shared production and transport checks to the publisher', () => {
    const env = { DATABASE_URL: base.DATABASE_URL };
    expect(() =>
      loadPublisherConfig({ ...env, NODE_ENV: 'production', ALLOW_INSECURE_DESTINATIONS: '1' }),
    ).toThrow(/cannot be enabled in production/);
    expect(() => loadPublisherConfig({ ...env, QUEUE_TRANSPORT: 'servicebus' })).toThrow(
      /SERVICE_BUS_NAMESPACE/,
    );
    expect(() => loadPublisherConfig({ ...env, RETENTION_EVENT_DAYS: '0' })).toThrow(
      /RETENTION_EVENT_DAYS/,
    );
  });
});
