import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadMigrateConfig } from '../../src/config/env.js';
import { createDb } from '../../src/db/client.js';
import { recordQuarantine } from '../../src/db/quarantine.js';
import { quarantinedPayloads } from '../../src/db/schema.js';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from '../../src/lib/valkey.js';
import { createProcessor } from '../../src/worker/processor.js';
import { startWorkers } from '../../src/worker/run.js';
import { uniquePayload } from '../fixtures/duplicates.js';
import { sample } from '../fixtures/sample-expectations.js';
import { testDbEnv } from './global-setup.js';
import { API_KEY, buildTestApp, jsonHeaders, testApiConfig, type TestApp } from './helpers.js';

const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 4 }, { warn: () => {} });
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const processPayload = (payload: unknown) =>
  createProcessor({ db, logger })({ id: 'quarantine-test', data: payload as never });

let testApp: TestApp;
let workerConnection: Redis;
let workers: { stop(): Promise<void> };

const get = (url: string) => testApp.app.inject({ method: 'GET', url, headers: { 'x-api-key': API_KEY } });
const postWebhook = (payload: unknown) =>
  testApp.app.inject({ method: 'POST', url: '/api/webhook/tive', headers: jsonHeaders(), payload: JSON.stringify(payload) });
const replay = (uuid: string) =>
  testApp.app.inject({ method: 'POST', url: `/api/quarantine/${uuid}/replay`, headers: { 'x-api-key': API_KEY } });

async function rowFor(imei: string) {
  const [row] = await db.select().from(quarantinedPayloads).where(eq(quarantinedPayloads.deviceImei, imei));
  return row;
}

async function eventually<T>(read: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  testApp = await buildTestApp({ JOB_ATTEMPTS: '1', JOB_BACKOFF_MS: '1' }, { db });
  workerConnection = createValkeyClient(testApiConfig(), 'worker', { warn: () => {} });
  await waitUntilReady(workerConnection, 5000);
  workers = startWorkers({
    db,
    pool,
    connection: workerConnection,
    logger,
    concurrency: 2,
    tiveQueue: testApp.queueName,
    quarantineQueue: testApp.quarantineQueueName,
    statsPrefix: testApp.statsPrefix,
  });
});

afterAll(async () => {
  await workers.stop();
  await testApp.cleanup();
  await closeValkeyClient(workerConnection);
  await pool.end();
});

describe('webhook quarantine', () => {
  it('answers 400 and stores the rejected body once, counting repeats', async () => {
    const payload = { ...sample('Biologics Replenishment Shipment'), DeviceId: uniquePayload().DeviceId };
    const first = await postWebhook(payload);
    expect(first.statusCode).toBe(400);
    expect(first.json()).toEqual({
      error: 'validation_failed',
      message: expect.stringContaining('EntryTimeEpoch'),
      quarantined: true,
    });

    const stored = await eventually(() => rowFor(payload.DeviceId));
    expect(stored).toMatchObject({
      stage: 'validation',
      reason: first.json().message,
      entryTimeEpoch: 1739561246,
      body: payload,
      receiveCount: 1,
    });

    await postWebhook(payload);
    const repeated = await eventually(async () => {
      const row = await rowFor(payload.DeviceId);
      return row && row.receiveCount === 2 ? row : undefined;
    });
    expect(repeated.uuid).toBe(stored.uuid);
    expect(repeated.lastReceivedAt.getTime()).toBeGreaterThanOrEqual(stored.lastReceivedAt.getTime());
  });

  it('stores a body with a U+0000 character instead of failing on it', async () => {
    const imei = uniquePayload().DeviceId;
    const response = await postWebhook({ ...uniquePayload(), DeviceId: imei, DeviceName: 'A\u0000B' });
    expect(response.statusCode).toBe(400);
    const stored = await eventually(() => rowFor(imei));
    expect((stored.body as { DeviceName: string }).DeviceName).toBe('A\uFFFDB');
  });

  it('never quarantines an unauthenticated body', async () => {
    const imei = uniquePayload().DeviceId;
    const response = await testApp.app.inject({
      method: 'POST',
      url: '/api/webhook/tive',
      headers: { 'content-type': 'application/json', 'x-api-key': 'wrong' },
      payload: JSON.stringify({ DeviceId: imei }),
    });
    expect(response.statusCode).toBe(401);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await rowFor(imei)).toBeUndefined();
  });
});

describe('quarantine endpoints', () => {
  it('lists the newest first and returns one by uuid with ISO timestamps', async () => {
    const imei = uniquePayload().DeviceId;
    const uuid = await recordQuarantine(db, { stage: 'validation', reason: 'test', body: { DeviceId: imei } });

    const list = await get('/api/quarantine?limit=5');
    expect(list.statusCode).toBe(200);
    expect(list.json().quarantined[0]).toMatchObject({ uuid, device_imei: imei });
    expect(list.json().quarantined[0]).not.toHaveProperty('body');

    const one = await get(`/api/quarantine/${uuid}`);
    expect(one.statusCode).toBe(200);
    expect(one.json()).toMatchObject({
      uuid,
      stage: 'validation',
      reason: 'test',
      device_imei: imei,
      entry_time_epoch: null,
      receive_count: 1,
      first_received_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      replayed_at: null,
      replay_job_id: null,
      body: { DeviceId: imei },
    });
    expect((await get(`/api/quarantine/${randomUUID()}`)).statusCode).toBe(404);
    expect((await get('/api/quarantine/not-a-uuid')).statusCode).toBe(400);
  });

  it('replays a payload that now passes, queues it and records the job', async () => {
    const payload = uniquePayload();
    const uuid = await recordQuarantine(db, { stage: 'transform', reason: 'fixed since', body: payload });

    const response = await replay(uuid);
    expect(response.statusCode).toBe(202);
    const { job_id: jobId } = response.json();
    expect(jobId).toMatch(/^tive-[0-9a-f]{64}$/);

    const status = await eventually(async () => {
      const body = (await get(`/api/jobs/${jobId}`)).json();
      return body.state === 'completed' ? body : undefined;
    });
    expect(status.outcome).toBe('stored');
    expect((await get(`/api/quarantine/${uuid}`)).json()).toMatchObject({
      replayed_at: expect.any(String),
      replay_job_id: jobId,
    });
  });

  it('refuses to replay a payload that still fails, updating its reason', async () => {
    const body = { ...uniquePayload(), EntryTimeEpoch: 1739561246 };
    const uuid = await recordQuarantine(db, { stage: 'validation', reason: 'old', body });
    const response = await replay(uuid);
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('validation_failed');
    expect((await get(`/api/quarantine/${uuid}`)).json().reason).toBe(response.json().message);
  });

  it('refuses to replay a body the quarantine had to alter to store it', async () => {
    const payload = uniquePayload();
    for (const EntityName of ['Pallet\u0000A', 'Pallet\ud800A']) {
      const uuid = await recordQuarantine(db, { stage: 'validation', reason: 'x', body: { ...payload, EntityName } });
      const row = (await get(`/api/quarantine/${uuid}`)).json();
      expect(row).toMatchObject({ body_altered: 'sanitized', body: { EntityName: 'Pallet\uFFFDA' } });
      const response = await replay(uuid);
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe('body_altered');
    }
  });

  it('refuses to replay a conflict and answers 404 for an unknown uuid', async () => {
    const uuid = await recordQuarantine(db, { stage: 'conflict', reason: 'x', body: uniquePayload() });
    expect((await replay(uuid)).statusCode).toBe(409);
    expect((await replay(randomUUID())).statusCode).toBe(404);
  });
});

describe('GET /api/shipments/:shipment_id/readings', () => {
  it("returns one shipment's readings, newest first", async () => {
    const shipment = `SHIP-${randomUUID()}`;
    const base = uniquePayload({ ShipmentId: shipment });
    const later = { ...base, EntryTimeEpoch: base.EntryTimeEpoch + 60_000 };
    const other = uniquePayload({ ShipmentId: null, Shipment: { Id: shipment } });
    for (const payload of [base, later, other, uniquePayload()]) await processPayload(payload);

    const response = await get(`/api/shipments/${encodeURIComponent(shipment)}/readings`);
    expect(response.statusCode).toBe(200);
    const { readings } = response.json();
    expect(readings).toHaveLength(3);
    expect(readings[0].payloads).not.toHaveProperty('tive_payload');
    expect(readings[0].payloads).toHaveProperty('paxafe_sensor');
    expect(readings.every((reading: { shipment_id: string }) => reading.shipment_id === shipment)).toBe(true);
    expect(readings[0].timestamp).toBeGreaterThanOrEqual(readings[1].timestamp);
  });
});

describe('API docs', () => {
  it('serves an OpenAPI 3.1 document covering every API route', async () => {
    const response = await testApp.app.inject({ method: 'GET', url: '/docs/json' });
    expect(response.statusCode).toBe(200);
    const doc = response.json();
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        '/api/webhook/tive',
        '/api/jobs/{job_id}',
        '/api/readings',
        '/api/shipments/{shipment_id}/readings',
        '/api/quarantine',
        '/api/quarantine/{uuid}/replay',
      ]),
    );
    expect(doc.components.securitySchemes.apiKey).toEqual({ type: 'apiKey', in: 'header', name: 'x-api-key' });
  });

  it('serves the Swagger UI page', async () => {
    const response = await testApp.app.inject({ method: 'GET', url: '/docs' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
  });
});
