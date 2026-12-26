import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadApiConfig, loadMigrateConfig, loadWorkerConfig } from '../../src/config/env.js';
import { digestEquals, sha256 } from '../../src/lib/crypto.js';
import { loggerOptions } from '../../src/lib/logger.js';
import { normalizeLocationSource, toDeviceAndReading, toPaxafe } from '../../src/transform/tive-to-paxafe.js';
import type { TivePayload } from '../../src/transform/types.js';
import { validateLocation, validateSensor } from '../../src/validation/paxafe.js';
import { createDependencyCheck, startWatchdog } from '../../src/worker/watchdog.js';
import { sample } from '../fixtures/sample-expectations.js';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const postgresEnv = {
  POSTGRES_HOST: 'localhost',
  POSTGRES_PORT: '5432',
  POSTGRES_USER: 'iot',
  POSTGRES_PASSWORD: 'qa-pg',
  POSTGRES_DB: 'iot',
};

const apiEnv = {
  ...postgresEnv,
  DATABASE_POOL_MAX: '10',
  HOST: '0.0.0.0',
  PORT: '3000',
  TIVE_API_KEY: 'qa-key',
  VALKEY_URL: 'redis://localhost:6379',
  VALKEY_PASSWORD: 'qa-valkey',
  VALKEY_CONNECT_TIMEOUT_MS: '2000',
  VALKEY_COMMAND_TIMEOUT_MS: '1000',
  RATE_LIMIT_MAX: '100',
  RATE_LIMIT_WINDOW_MS: '60000',
  JOB_ATTEMPTS: '6',
  JOB_BACKOFF_MS: '1000',
};

function missingVariables(load: () => unknown): string[] {
  try {
    load();
  } catch (err) {
    if (err instanceof ConfigError) return err.variables;
    throw err;
  }
  return [];
}

describe('TC-12: Tive to PAXAFE transformation', () => {
  it('TC-12: maps the cellular sample to PAXAFE rows that pass the PAXAFE schemas', () => {
    const dto = toPaxafe(sample('Cellular Location Only'));
    expect(validateSensor(dto.sensor)).toBe(true);
    expect(validateLocation(dto.location)).toBe(true);

    const { device, reading } = toDeviceAndReading(dto);
    expect(device).toEqual({
      imei: '866088073468441',
      name: 'C345678',
      provider: 'Tive',
      type: 'Active',
      firstSeenAt: 1739388446000,
      lastSeenAt: 1739388446000,
    });
    expect(reading).toEqual({
      timestamp: 1739388446000,
      accountId: 478,
      shipmentId: null,
      temperature: -18.5,
      probeTemperature: null,
      humidity: 25,
      lightLevel: 0,
      accelerometerX: 0,
      accelerometerY: 0,
      accelerometerZ: 0.995,
      accelerometerMagnitude: 0.995,
      latitude: 51.5074,
      longitude: -0.1278,
      locationAccuracy: 500,
      locationAccuracyCategory: 'Medium',
      locationSource: 'Cellular',
      fullAddress: 'London, UK',
      batteryLevel: 45,
      cellularDbm: -90,
      wifiAccessPoints: 0,
      qualityFlags: ['probe_temperature_sentinel'],
    });
  });

  it('TC-12: maps missing readings to null and keeps zero readings', () => {
    const payload: TivePayload = {
      DeviceId: '866088073468442',
      DeviceName: 'D456789',
      EntryTimeEpoch: 1739474846000,
      Temperature: { Celsius: 0 },
      Light: { Lux: 0 },
      Location: { Latitude: 0, Longitude: 0, LocationMethod: null, Accuracy: null },
    };
    const dto = toPaxafe(payload);
    expect(validateSensor(dto.sensor)).toBe(true);
    expect(validateLocation(dto.location)).toBe(true);
    const { reading } = toDeviceAndReading(dto);
    expect(reading).toMatchObject({
      temperature: 0,
      lightLevel: 0,
      humidity: null,
      accelerometerX: null,
      accelerometerY: null,
      accelerometerZ: null,
      accelerometerMagnitude: null,
      latitude: 0,
      longitude: 0,
      locationAccuracy: null,
      locationAccuracyCategory: null,
      locationSource: null,
      fullAddress: null,
      batteryLevel: null,
      cellularDbm: null,
      wifiAccessPoints: null,
    });
  });

  it.each<[unknown, string | null]>([
    [' GPS ', 'GPS'],
    ['WiFi', 'WiFi'],
    ['wifi', 'WiFi'],
    ['CELL', 'Cellular'],
    ['bluetooth', null],
    [undefined, null],
    [7, null],
  ])('TC-12: normalizes LocationMethod %j to %j', (raw, expected) => {
    expect(normalizeLocationSource(raw)).toBe(expected);
  });
});

describe('TC-13: startup configuration', () => {
  it('TC-13: fails the API and worker loaders naming a missing VALKEY_URL instead of defaulting it', () => {
    const { VALKEY_URL: _url, ...withoutUrl } = apiEnv;
    expect(missingVariables(() => loadApiConfig(withoutUrl))).toContain('VALKEY_URL');
    expect(
      missingVariables(() =>
        loadWorkerConfig({ ...withoutUrl, ...postgresEnv, DATABASE_POOL_MAX: '10', WORKER_CONCURRENCY: '5' }),
      ),
    ).toContain('VALKEY_URL');
  });

  it('TC-13: refuses blank secrets and names them without printing values', () => {
    let message = '';
    try {
      loadApiConfig({ ...apiEnv, TIVE_API_KEY: '   ', PORT: '' });
    } catch (err) {
      message = (err as Error).message;
      expect(err).toBeInstanceOf(ConfigError);
    }
    expect(message).toContain('TIVE_API_KEY');
    expect(message).toContain('PORT');
    expect(loadMigrateConfig(postgresEnv).POSTGRES_DB).toBe('iot');
  });

  it('TC-13: requires dashboard credentials only when the dashboard is enabled', () => {
    expect(loadApiConfig(apiEnv).QUEUE_UI_ENABLED).toBe(false);
    expect(missingVariables(() => loadApiConfig({ ...apiEnv, QUEUE_UI_ENABLED: 'true' }))).toEqual(
      expect.arrayContaining(['QUEUE_UI_USER', 'QUEUE_UI_PASSWORD']),
    );
    expect(
      loadApiConfig({ ...apiEnv, QUEUE_UI_ENABLED: 'true', QUEUE_UI_USER: 'admin', QUEUE_UI_PASSWORD: 'pw' })
        .QUEUE_UI_ENABLED,
    ).toBe(true);
  });

  it.each<[string | undefined, unknown]>([
    [undefined, false],
    ['false', false],
    ['true', true],
    ['2', 2],
    ['10.0.0.0/8, 192.168.0.1', ['10.0.0.0/8', '192.168.0.1']],
  ])('TC-13: reads TRUST_PROXY %j as %j', (value, expected) => {
    expect(loadApiConfig({ ...apiEnv, TRUST_PROXY: value }).TRUST_PROXY).toEqual(expected);
  });
});

describe('TC-17: secrets in logs and key comparison', () => {
  it('TC-17: redacts x-api-key and authorization headers in JSON logs', () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    pino(loggerOptions('info'), stream).info(
      { reqId: 'qa-request', req: { headers: { 'x-api-key': 'qa-secret-key', authorization: 'Basic cWE6cHc=' } } },
      'request',
    );
    const logged = JSON.parse(lines[0]!);
    expect(logged.req.headers).toEqual({ 'x-api-key': '[REDACTED]', authorization: '[REDACTED]' });
    expect(logged.reqId).toBe('qa-request');
    expect(lines[0]).not.toContain('qa-secret-key');
  });

  it('TC-17: compares keys of any length by SHA-256 digest', () => {
    expect(digestEquals(sha256('qa-key'), sha256('qa-key'))).toBe(true);
    expect(digestEquals(sha256('qa-key'), sha256('qa-kez'))).toBe(false);
    expect(digestEquals(sha256('qa-key'), sha256('a much longer candidate key'))).toBe(false);
  });
});

describe('TC-18: pinned dependencies', () => {
  it('TC-18: pins drizzle-orm, drizzle-kit and pg to exact versions that the lockfile installs', () => {
    const pkg = JSON.parse(read('package.json'));
    const lock = JSON.parse(read('package-lock.json'));
    const versions = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, string>;
    for (const name of ['drizzle-orm', 'drizzle-kit', 'pg']) {
      expect(versions[name], name).toMatch(/^\d+\.\d+\.\d+$/);
      expect(lock.packages[`node_modules/${name}`].version, name).toBe(versions[name]);
    }
  });
});

describe('TC-19: worker dependency watchdog', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('TC-19: pauses the worker while Valkey or PostgreSQL is down and resumes it once both answer', async () => {
    vi.useFakeTimers();
    let paused = false;
    const worker = {
      isPaused: () => paused,
      pause: vi.fn(async () => {
        paused = true;
      }),
      resume: vi.fn(() => {
        paused = false;
      }),
    };
    const connection = { status: 'reconnecting', ping: vi.fn(async () => 'PONG') };
    let postgresUp = true;
    const pool = {
      connect: vi.fn(async () => {
        if (!postgresUp) throw new Error('ECONNREFUSED');
        return { query: async () => ({ rows: [] }), release: () => {}, on: () => {}, off: () => {} };
      }),
    };
    const checkDependencies = createDependencyCheck({ pool, connection } as never);
    const checks = () => checkDependencies(50);
    const watchdog = startWatchdog({ worker, checks, logger: { info: () => {}, warn: () => {}, error: () => {} }, intervalMs: 100 });

    await vi.advanceTimersByTimeAsync(100);
    expect(worker.pause).toHaveBeenCalledWith(true);
    expect(connection.ping).not.toHaveBeenCalled();

    connection.status = 'ready';
    await vi.advanceTimersByTimeAsync(100);
    expect(worker.resume).toHaveBeenCalledTimes(1);

    postgresUp = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(worker.pause).toHaveBeenCalledTimes(2);

    await watchdog.stop();
  });
});

describe('TC-20: migration artifacts', () => {
  it('TC-20: ships committed migrations with their journal and runs them through a standalone script', () => {
    const journal = JSON.parse(read('drizzle/meta/_journal.json'));
    const tags = journal.entries.map((entry: { tag: string }) => entry.tag);
    expect(tags.length).toBeGreaterThan(0);
    expect(read(`drizzle/${tags[0]}.sql`)).toContain('CREATE TABLE');
    for (const tag of tags) expect(read(`drizzle/${tag}.sql`).trim()).not.toBe('');

    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts.migrate).toContain('dist/db/migrate.js');
    expect(Object.keys(pkg.dependencies)).not.toContain('drizzle-kit');

    const dockerfile = read('Dockerfile');
    expect(dockerfile).toMatch(/COPY\s+drizzle\s+\.\/drizzle/);
    expect(dockerfile).toMatch(/COPY\s+schemas\s+\.\/schemas/);
    expect(dockerfile).toContain('--omit=dev');
    // The API migrates only when asked to, for single-service hosting.
    expect(read('src/server.ts')).toMatch(/if \(config\.MIGRATE_ON_START\) await runMigrations/);
  });
});
