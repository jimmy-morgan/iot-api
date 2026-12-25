import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMigrateConfig } from '../../src/config/env.js';
import { createDb } from '../../src/db/client.js';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from '../../src/lib/valkey.js';
import { toPaxafe } from '../../src/transform/tive-to-paxafe.js';
import type { TivePayload } from '../../src/transform/types.js';
import { createProcessor } from '../../src/worker/processor.js';
import { uniquePayload } from '../fixtures/duplicates.js';
import { testDbEnv } from './global-setup.js';
import { API_KEY, buildTestApp, OPS_API_KEY, jsonHeaders, testApiConfig, type TestApp } from './helpers.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNKNOWN_JOB_ID = `tive-${'0'.repeat(64)}`;
const UNKNOWN_UUID = '019b4f2e-0000-7000-8000-000000000000';

const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 4 }, { warn: () => {} });
const processor = createProcessor({ db, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
const processPayload = (payload: TivePayload) => processor({ id: 'inspect-test', data: payload });

let testApp: TestApp;
let workerConnection: Redis;

const get = (url: string, headers: Record<string, string> = { 'x-api-key': OPS_API_KEY }) =>
  testApp.app.inject({ method: 'GET', url, headers });

const post = (payload: TivePayload) =>
  testApp.app.inject({ method: 'POST', url: '/api/webhook/tive', headers: jsonHeaders(), payload: JSON.stringify(payload) });

/** Runs a worker on the test queue until every given job has finished, then stops it. */
async function runJobs(jobIds: string[], handle: (job: Job<TivePayload>) => Promise<unknown>) {
  const pending = new Set(jobIds);
  const worker = new Worker<TivePayload>(testApp.queueName, handle, { connection: workerConnection, autorun: false });
  const finished = new Promise<void>((resolve) => {
    const settle = (job: Job | undefined) => {
      pending.delete(job?.id ?? '');
      if (pending.size === 0) resolve();
    };
    worker.on('completed', settle);
    worker.on('failed', settle);
  });
  void worker.run();
  await finished;
  await worker.close();
}

beforeAll(async () => {
  testApp = await buildTestApp({ JOB_ATTEMPTS: '1', JOB_BACKOFF_MS: '1' }, { db });
  workerConnection = createValkeyClient(testApiConfig(), 'worker', { warn: () => {} });
  await waitUntilReady(workerConnection, 5000);
});

afterAll(async () => {
  await testApp.cleanup();
  await closeValkeyClient(workerConnection);
  await pool.end();
});

beforeEach(async () => {
  await db.execute(sql`TRUNCATE reading_payloads, readings, devices RESTART IDENTITY`);
});

describe('inspection routes', () => {
  const routes = [`/api/jobs/${UNKNOWN_JOB_ID}`, '/api/readings', `/api/readings/${UNKNOWN_UUID}`, '/api/devices/863257063350583/readings'];

  it.each(routes)('answers %s with 401 without a key or with a wrong one', async (url) => {
    for (const headers of [{}, { 'x-api-key': 'wrong' }] as Record<string, string>[]) {
      const response = await get(url, headers);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: 'unauthorized' });
    }
  });

  it.each([
    ['GET', '/api/readings'],
    ['GET', `/api/jobs/tive-${'0'.repeat(64)}`],
    ['GET', '/api/quarantine'],
    ['POST', '/api/quarantine/00000000-0000-7000-8000-000000000000/replay'],
  ] as const)('refuses the Tive key on %s %s with 403', async (method, url) => {
    const response = await testApp.app.inject({ method, url, headers: { 'x-api-key': API_KEY } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'forbidden' });
  });

  it('shares the webhook rate limit and answers 429 with Retry-After', async () => {
    const limited = await buildTestApp({ RATE_LIMIT_MAX: '2' }, { db });
    try {
      const inject = () => limited.app.inject({ method: 'GET', url: '/api/readings', headers: { 'x-api-key': OPS_API_KEY } });
      expect((await inject()).statusCode).toBe(200);
      expect((await inject()).statusCode).toBe(200);
      const response = await inject();
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBeDefined();
    } finally {
      await limited.cleanup();
    }
  });

  describe('GET /api/jobs/:job_id', () => {
    it('reports a queued job as waiting, then stored with the reading and device UUIDs', async () => {
      const payload = uniquePayload();
      const { job_id: jobId } = (await post(payload)).json();
      expect((await get(`/api/jobs/${jobId}`)).json()).toEqual({ job_id: jobId, state: 'waiting', outcome: null });

      await runJobs([jobId], (job) => processor(job));

      const status = (await get(`/api/jobs/${jobId}`)).json();
      expect(status).toEqual({
        job_id: jobId,
        state: 'completed',
        outcome: 'stored',
        device_uuid: expect.stringMatching(UUID_V7),
        reading_uuid: expect.stringMatching(UUID_V7),
      });
      const reading = (await get(`/api/readings/${status.reading_uuid}`)).json();
      expect(reading.device.uuid).toBe(status.device_uuid);
    });

    it('reports duplicate, legacy and failed outcomes from the job', async () => {
      const outcomes: Record<string, () => unknown> = {
        duplicate: () => ({ status: 'duplicate', reading_uuid: null }),
        legacy: () => ({ status: 'stored', sensor_uuid: UNKNOWN_UUID, location_uuid: UNKNOWN_UUID }),
        unrecoverable: () => {
          throw new UnrecoverableError('paxafe_validation_failed');
        },
        database: () => {
          throw new Error('Failed query: insert into "readings"\nparams: 40.81,Bronx');
        },
      };
      const jobIds: Record<string, string> = {};
      for (const name of Object.keys(outcomes)) {
        jobIds[name] = (await post(uniquePayload({ DeviceName: name }))).json().job_id;
      }
      await runJobs(Object.values(jobIds), async (job) => outcomes[job.data.DeviceName]!());

      expect((await get(`/api/jobs/${jobIds.duplicate}`)).json()).toMatchObject({ state: 'completed', outcome: 'duplicate' });
      expect((await get(`/api/jobs/${jobIds.legacy}`)).json()).toMatchObject({
        outcome: 'stored',
        device_uuid: null,
        reading_uuid: UNKNOWN_UUID,
      });
      expect((await get(`/api/jobs/${jobIds.unrecoverable}`)).json()).toMatchObject({
        state: 'failed',
        outcome: 'failed',
        failure_reason: 'paxafe_validation_failed',
      });
      const database = await get(`/api/jobs/${jobIds.database}`);
      expect(database.json()).toMatchObject({ state: 'failed', failure_reason: 'persist_failed' });
      expect(database.body).not.toContain('Bronx');
    });

    it('answers 404 for a removed or unknown job and 400 for a malformed id', async () => {
      const { job_id: jobId } = (await post(uniquePayload())).json();
      await testApp.app.clients.queue.remove(jobId);
      for (const id of [jobId, UNKNOWN_JOB_ID]) {
        const response = await get(`/api/jobs/${id}`);
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: 'not_found' });
      }
      const malformed = await get('/api/jobs/tive-xyz');
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json()).toMatchObject({ error: 'validation_failed' });
    });
  });

  it('keeps one reading for a redelivery, before and after its job is removed', async () => {
    const payload = uniquePayload();
    const first = (await post(payload)).json().job_id;
    expect((await post(payload)).json().job_id).toBe(first);
    await runJobs([first], (job) => processor(job));
    expect((await get('/api/readings')).json().readings).toHaveLength(1);

    await testApp.app.clients.queue.remove(first);
    expect((await post(payload)).json().job_id).toBe(first);
    await runJobs([first], (job) => processor(job));

    expect((await get(`/api/jobs/${first}`)).json()).toMatchObject({ state: 'completed', outcome: 'duplicate' });
    expect((await get('/api/readings')).json().readings).toHaveLength(1);
  });

  describe('GET /api/readings/:uuid', () => {
    it('returns the device, the reading, its GeoJSON point and its three JSON documents', async () => {
      const payload = uniquePayload();
      const result = await processPayload(payload);
      if (result.status !== 'stored') throw new Error('expected a stored reading');

      const response = await get(`/api/readings/${result.reading_uuid.toUpperCase()}`);
      expect(response.statusCode).toBe(200);
      const expected = toPaxafe(payload);
      expect(response.json()).toEqual({
        uuid: result.reading_uuid,
        timestamp: payload.EntryTimeEpoch,
        account_id: 478,
        shipment_id: 'CL-13686/PHARMA-SHIP/COLD-LOGISTICS',
        temperature: 10.08,
        probe_temperature: 9.94,
        humidity: 38.7,
        light_level: 0,
        accelerometer_x: -0.563,
        accelerometer_y: -0.438,
        accelerometer_z: 0.688,
        accelerometer_magnitude: 0.99,
        latitude: 40.810562,
        longitude: -73.879285,
        location_accuracy: 23,
        location_accuracy_category: 'High',
        location_source: 'WiFi',
        full_address: '114 Hunts Point Market, Bronx, NY 10474, USA',
        battery_level: 65,
        cellular_dbm: -100,
        wifi_access_points: 5,
        quality_flags: [],
        location: { type: 'Point', coordinates: [-73.879285, 40.810562] },
        device: {
          uuid: result.device_uuid,
          imei: payload.DeviceId,
          name: 'A571992',
          provider: 'Tive',
          type: 'Active',
          first_seen_at: payload.EntryTimeEpoch,
          last_seen_at: payload.EntryTimeEpoch,
        },
        payloads: { tive_payload: payload, paxafe_sensor: expected.sensor, paxafe_location: expected.location },
      });
    });

    it('answers 404 for an unknown UUID and 400 for a malformed one', async () => {
      const unknown = await get(`/api/readings/${UNKNOWN_UUID}`);
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual({ error: 'not_found' });
      expect((await get('/api/readings/not-a-uuid')).statusCode).toBe(400);
    });
  });

  describe('lists', () => {
    it('returns 20 readings by default, most recently stored first, and checks limit', async () => {
      const base = uniquePayload();
      const stored: string[] = [];
      for (let i = 0; i < 25; i++) {
        // Older timestamps are stored later, so storage order and time order differ.
        const result = await processPayload({ ...base, EntryTimeEpoch: base.EntryTimeEpoch - i * 1000 });
        if (result.status === 'stored') stored.push(result.reading_uuid);
      }

      const response = await get('/api/readings');
      expect(response.statusCode).toBe(200);
      const uuids = response.json().readings.map((reading: { uuid: string }) => reading.uuid);
      expect(uuids).toEqual(stored.slice(5).reverse());

      expect((await get('/api/readings?limit=100')).json().readings).toHaveLength(25);
      for (const limit of ['0', '101', '1.5', 'abc']) {
        expect((await get(`/api/readings?limit=${limit}`)).statusCode, limit).toBe(400);
      }
    });

    it("lists one device's readings, newest timestamp first", async () => {
      const mine = uniquePayload();
      const older = { ...mine, EntryTimeEpoch: mine.EntryTimeEpoch - 60_000 };
      await processPayload(mine);
      await processPayload(older);
      await processPayload(uniquePayload());

      const response = await get(`/api/devices/${mine.DeviceId}/readings?limit=10`);
      expect(response.statusCode).toBe(200);
      const timestamps = response.json().readings.map((reading: { timestamp: number }) => reading.timestamp);
      expect(timestamps).toEqual([mine.EntryTimeEpoch, older.EntryTimeEpoch]);

      const unknown = await get('/api/devices/999999999999999/readings');
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toEqual({ error: 'not_found' });
      expect((await get('/api/devices/12ab/readings')).statusCode).toBe(400);
    });
  });

  it('answers 503 when PostgreSQL cannot be used', async () => {
    const stopped = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 1 }, { warn: () => {} });
    await stopped.pool.end();
    const unavailable = await buildTestApp({}, { db: stopped.db });
    try {
      const response = await unavailable.app.inject({
        method: 'GET',
        url: '/api/readings',
        headers: { 'x-api-key': OPS_API_KEY },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'service_unavailable' });
    } finally {
      await unavailable.cleanup();
    }
  });
});
