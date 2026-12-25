import { describe, expect, it } from 'vitest';
import { apiKeysOf, ConfigError, loadApiConfig, loadMigrateConfig, loadWorkerConfig } from '../../src/config/env.js';

const valkey = {
  VALKEY_URL: 'redis://localhost:6379',
  VALKEY_PASSWORD: 'valkey-secret',
  VALKEY_CONNECT_TIMEOUT_MS: '2000',
};

const postgres = {
  POSTGRES_HOST: 'localhost',
  POSTGRES_PORT: '5432',
  POSTGRES_USER: 'iot',
  POSTGRES_PASSWORD: 'pg-secret',
  POSTGRES_DB: 'iot',
};

const api = {
  ...valkey,
  ...postgres,
  DATABASE_POOL_MAX: '10',
  NODE_ENV: 'development',
  LOG_LEVEL: 'info',
  HOST: '0.0.0.0',
  PORT: '3000',
  TIVE_API_KEY: 'tive-secret',
  VALKEY_COMMAND_TIMEOUT_MS: '1000',
  RATE_LIMIT_MAX: '100',
  RATE_LIMIT_WINDOW_MS: '60000',
  JOB_ATTEMPTS: '6',
  JOB_BACKOFF_MS: '1000',
};

const worker = { ...valkey, ...postgres, DATABASE_POOL_MAX: '10', WORKER_CONCURRENCY: '5' };

function configErrorOf(load: () => unknown): ConfigError {
  try {
    load();
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error('expected a ConfigError');
}

describe('loadApiConfig', () => {
  it('parses a complete environment without worker variables', () => {
    const config = loadApiConfig(api);
    expect(config).toMatchObject({
      PORT: 3000,
      RATE_LIMIT_MAX: 100,
      JOB_ATTEMPTS: 6,
      QUEUE_UI_ENABLED: false,
      QUEUE_UI_READ_ONLY: false,
      POSTGRES_PORT: 5432,
      DATABASE_POOL_MAX: 10,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it.each([...Object.keys(postgres), 'DATABASE_POOL_MAX'])('fails without %s', (name) => {
    expect(configErrorOf(() => loadApiConfig({ ...api, [name]: undefined })).variables).toEqual([name]);
  });

  it('requires VALKEY_URL', () => {
    expect(configErrorOf(() => loadApiConfig({ ...api, VALKEY_URL: undefined })).message).toContain('VALKEY_URL');
  });

  it.each([
    ['false', false],
    [undefined, false],
    ['true', true],
  ])('parses QUEUE_UI_ENABLED %j as %j', (value, expected) => {
    const env = { ...api, QUEUE_UI_ENABLED: value, QUEUE_UI_USER: 'admin', QUEUE_UI_PASSWORD: 'ui-secret' };
    expect(loadApiConfig(env).QUEUE_UI_ENABLED).toBe(expected);
  });

  it('parses QUEUE_UI_READ_ONLY and rejects an unknown value', () => {
    expect(loadApiConfig({ ...api, QUEUE_UI_READ_ONLY: 'true' }).QUEUE_UI_READ_ONLY).toBe(true);
    expect(configErrorOf(() => loadApiConfig({ ...api, QUEUE_UI_READ_ONLY: 'yes' })).variables).toEqual(['QUEUE_UI_READ_ONLY']);
  });

  it('rejects an unknown QUEUE_UI_ENABLED value', () => {
    expect(configErrorOf(() => loadApiConfig({ ...api, QUEUE_UI_ENABLED: 'yes' })).variables).toEqual(['QUEUE_UI_ENABLED']);
  });

  it('requires queue UI credentials only when the UI is enabled', () => {
    const error = configErrorOf(() => loadApiConfig({ ...api, QUEUE_UI_ENABLED: 'true', QUEUE_UI_USER: ' ' }));
    expect(error.variables.sort()).toEqual(['QUEUE_UI_PASSWORD', 'QUEUE_UI_USER']);
  });

  it.each(['TIVE_API_KEY', 'VALKEY_PASSWORD', 'HOST'])('rejects an empty or blank %s', (name) => {
    expect(configErrorOf(() => loadApiConfig({ ...api, [name]: '' })).variables).toEqual([name]);
    expect(configErrorOf(() => loadApiConfig({ ...api, [name]: '   ' })).variables).toEqual([name]);
  });

  it.each(['PORT', 'RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW_MS', 'JOB_ATTEMPTS', 'JOB_BACKOFF_MS', 'VALKEY_COMMAND_TIMEOUT_MS'])(
    'rejects an empty, zero or non-numeric %s instead of coercing it',
    (name) => {
      for (const value of ['', '0', '1e3', '-1', '12abc']) {
        expect(configErrorOf(() => loadApiConfig({ ...api, [name]: value })).variables).toEqual([name]);
      }
    },
  );

  it('rejects a PORT above 65535', () => {
    expect(configErrorOf(() => loadApiConfig({ ...api, PORT: '65536' })).variables).toEqual(['PORT']);
  });

  it.each([
    ['false', false],
    [undefined, false],
    ['', false],
    ['  ', false],
    ['true', true],
    ['2', 2],
    ['10.0.0.0/8, 172.16.0.0/12', ['10.0.0.0/8', '172.16.0.0/12']],
  ])('parses TRUST_PROXY %j', (value, expected) => {
    expect(loadApiConfig({ ...api, TRUST_PROXY: value }).TRUST_PROXY).toEqual(expected);
  });

  it.each(['10.0.0.0/8,', ',,'])('rejects TRUST_PROXY %j with an empty entry', (value) => {
    expect(configErrorOf(() => loadApiConfig({ ...api, TRUST_PROXY: value })).variables).toEqual(['TRUST_PROXY']);
  });

  it('names missing variables but never their values', () => {
    const { TIVE_API_KEY: _, ...withoutKey } = api;
    const error = configErrorOf(() => loadApiConfig({ ...withoutKey, VALKEY_PASSWORD: '  ', PORT: 'secret-ish' }));
    expect(error.message).toContain('TIVE_API_KEY');
    expect(error.message).toContain('PORT');
    expect(error.message).not.toContain('secret-ish');
  });

  it('reads the given env object without touching process.env', () => {
    const before = { ...process.env };
    expect(() => loadApiConfig({})).toThrow(ConfigError);
    expect(process.env).toEqual(before);
  });
});

describe('loadWorkerConfig', () => {
  it('needs no TIVE_API_KEY, queue UI or POSTGRES_TEST_DB', () => {
    expect(loadWorkerConfig(worker)).toMatchObject({ POSTGRES_PORT: 5432, DATABASE_POOL_MAX: 10, WORKER_CONCURRENCY: 5 });
  });

  it('fails without PostgreSQL variables', () => {
    const { POSTGRES_HOST: _, ...withoutHost } = worker;
    expect(configErrorOf(() => loadWorkerConfig(withoutHost)).variables).toEqual(['POSTGRES_HOST']);
  });

  it.each(['POSTGRES_HOST', 'POSTGRES_USER', 'POSTGRES_DB', 'POSTGRES_PASSWORD'])('rejects a blank %s', (name) => {
    expect(configErrorOf(() => loadWorkerConfig({ ...worker, [name]: ' ' })).variables).toEqual([name]);
  });
});

describe('loadMigrateConfig', () => {
  it('needs only the PostgreSQL variables', () => {
    expect(loadMigrateConfig(postgres)).toMatchObject({ POSTGRES_HOST: 'localhost', POSTGRES_PORT: 5432 });
  });

  it('names its own missing variable', () => {
    const { POSTGRES_PASSWORD: _, ...withoutPassword } = postgres;
    expect(configErrorOf(() => loadMigrateConfig(withoutPassword)).variables).toEqual(['POSTGRES_PASSWORD']);
  });
});

describe('deployment options', () => {
  it('parses additional labeled API keys and lists every key with its label', () => {
    const config = loadApiConfig({ ...api, ADDITIONAL_API_KEYS: 'sender=sender-secret, ops=ops-secret' });
    expect(apiKeysOf(config)).toEqual([
      { label: 'tive', key: 'tive-secret' },
      { label: 'sender', key: 'sender-secret' },
      { label: 'ops', key: 'ops-secret' },
    ]);
    expect(loadApiConfig(api).ADDITIONAL_API_KEYS).toEqual([]);
  });

  it.each([
    ['a missing key', 'sender='],
    ['a missing separator', 'sender'],
    ['a repeated label', 'a=one,a=two'],
    ['the reserved tive label', 'tive=other'],
    ['an invalid label', 'Sender Key=one'],
    ['the main key reused', 'sender=tive-secret'],
  ])('refuses ADDITIONAL_API_KEYS with %s', (_name, value) => {
    expect(configErrorOf(() => loadApiConfig({ ...api, ADDITIONAL_API_KEYS: value })).variables).toEqual([
      'ADDITIONAL_API_KEYS',
    ]);
  });

  it('requires WORKER_CONCURRENCY only when the worker runs in the API process', () => {
    expect(loadApiConfig(api).WORKER_IN_PROCESS).toBe(false);
    expect(configErrorOf(() => loadApiConfig({ ...api, WORKER_IN_PROCESS: 'true' })).variables).toEqual([
      'WORKER_CONCURRENCY',
    ]);
    expect(loadApiConfig({ ...api, WORKER_IN_PROCESS: 'true', WORKER_CONCURRENCY: '2' })).toMatchObject({
      WORKER_IN_PROCESS: true,
      WORKER_CONCURRENCY: 2,
    });
  });

  it('defaults docs on, migrate-on-start and Postgres TLS off', () => {
    expect(loadApiConfig(api)).toMatchObject({ DOCS_ENABLED: true, MIGRATE_ON_START: false, POSTGRES_SSL: false });
    expect(loadApiConfig({ ...api, DOCS_ENABLED: 'false', POSTGRES_SSL: 'true' })).toMatchObject({
      DOCS_ENABLED: false,
      POSTGRES_SSL: true,
    });
  });

  it('accepts a Valkey without a password but still refuses a blank one', () => {
    const { VALKEY_PASSWORD: _password, ...withoutPassword } = api;
    expect(loadApiConfig(withoutPassword).VALKEY_PASSWORD).toBeUndefined();
    expect(configErrorOf(() => loadApiConfig({ ...api, VALKEY_PASSWORD: '  ' })).variables).toEqual(['VALKEY_PASSWORD']);
  });
});
