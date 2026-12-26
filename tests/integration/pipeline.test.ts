import { eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordQuarantine } from '../../src/db/quarantine.js';
import { quarantinedPayloads } from '../../src/db/schema.js';
import { createPipelineStats, END_TO_END_LATENCY_KEY } from '../../src/lib/pipeline-stats.js';
import { uniquePayload } from '../fixtures/duplicates.js';
import { API_KEY, buildTestApp, jsonHeaders, type TestApp } from './helpers.js';

let testApp: TestApp;
let client: Redis;

const pipeline = async () =>
  (await testApp.app.inject({ method: 'GET', url: '/api/pipeline', headers: { 'x-api-key': API_KEY } })).json();

const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 50 && !(await check()); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
};

beforeAll(async () => {
  testApp = await buildTestApp();
  client = testApp.app.clients.readinessClient;
});

afterAll(async () => {
  await testApp.cleanup();
});

describe('GET /api/pipeline', () => {
  it('needs the key', async () => {
    expect((await testApp.app.inject({ method: 'GET', url: '/api/pipeline' })).statusCode).toBe(401);
  });

  it('reports degraded with Valkey and PostgreSQL up but no worker heartbeat', async () => {
    const body = await pipeline();
    expect(body).toMatchObject({
      status: 'degraded',
      components: { api: 'accepting', valkey: 'connected', postgres: 'connected', worker: 'stale' },
      queue: { waiting: 0, active: 0, delayed: 0, failed: 0 },
    });
    expect(typeof body.counts.stored).toBe('number');
  });

  it('counts accepted and rejected webhooks, queue depth and ingest latency, and turns operational with a worker', async () => {
    await testApp.app.inject({ method: 'POST', url: '/api/webhook/tive', headers: jsonHeaders(), payload: uniquePayload() });
    await testApp.app.inject({
      method: 'POST',
      url: '/api/webhook/tive',
      headers: jsonHeaders(),
      payload: { ...uniquePayload(), DeviceId: '' },
    });
    const worker = createPipelineStats(client, testApp.statsPrefix);
    worker.heartbeat();
    worker.recordLatency(END_TO_END_LATENCY_KEY, 120);
    await until(async () => (await pipeline()).counts.received === 1);
    const body = await pipeline();
    expect(body.status).toBe('operational');
    expect(body.components.worker).toBe('running');
    expect(body.counts.received).toBe(1);
    expect(body.counted_since).toEqual(expect.any(String));
    expect(body.queue.waiting).toBe(1);
    expect(body.latency_ms.ingest_samples).toBe(1);
    expect(body.latency_ms.end_to_end_p95).toBe(120);
  });
  it('counts a byte-identical redelivery as a duplicate, since it reuses the job and never reaches the worker', async () => {
    const before = (await pipeline()).counts;
    const payload = uniquePayload();
    for (let i = 0; i < 2; i += 1) {
      const res = await testApp.app.inject({ method: 'POST', url: '/api/webhook/tive', headers: jsonHeaders(), payload });
      expect(res.statusCode).toBe(202);
    }
    await until(async () => (await pipeline()).counts.duplicate === before.duplicate + 1);
    const { counts } = await pipeline();
    expect(counts.received).toBe(before.received + 2);
    expect(counts.duplicate).toBe(before.duplicate + 1);
  });
});

describe('GET /api/pipeline table counts', () => {
  it('reads stored, rejected, conflict and dead-letter counts from PostgreSQL, so deleting rows lowers them', async () => {
    const { db } = testApp.app.clients;
    const before = (await pipeline()).counts;
    const imei = `9${Date.now()}`.slice(0, 15);
    const body = { DeviceId: imei, marker: Math.random() };
    for (let i = 0; i < 3; i += 1) await recordQuarantine(db, { stage: 'validation', reason: 'test', body });
    await recordQuarantine(db, { stage: 'conflict', reason: 'test', body });
    await recordQuarantine(db, { stage: 'dead_letter', reason: 'test', body });

    const during = (await pipeline()).counts;
    expect(during.rejected).toBe(before.rejected + 3);
    expect(during.conflict).toBe(before.conflict + 1);
    expect(during.dead_letter).toBe(before.dead_letter + 1);
    const readings = await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM readings`);
    expect(during.stored).toBe(Number(readings.rows[0]!.n));

    await db.delete(quarantinedPayloads).where(eq(quarantinedPayloads.deviceImei, imei));
    expect((await pipeline()).counts).toMatchObject({
      rejected: before.rejected,
      conflict: before.conflict,
      dead_letter: before.dead_letter,
    });
  });
});

describe('percentile', () => {
  it('is the nearest-rank p95', async () => {
    const { percentile } = await import('../../src/lib/pipeline-stats.js');
    expect(percentile([], 0.95)).toBeNull();
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95)).toBe(95);
  });
});

describe('GET /api/pipeline with Valkey down', () => {
  let down: TestApp;
  beforeAll(async () => {
    down = await buildTestApp(
      { VALKEY_URL: 'redis://127.0.0.1:1', VALKEY_CONNECT_TIMEOUT_MS: '200', VALKEY_COMMAND_TIMEOUT_MS: '300' },
      {},
      { waitForValkey: false },
    );
  });
  afterAll(async () => {
    await down.cleanup();
  });

  it('still answers, reporting the outage instead of failing closed like the webhook', async () => {
    const response = await down.app.inject({ method: 'GET', url: '/api/pipeline', headers: { 'x-api-key': API_KEY } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'down',
      components: { api: 'not_accepting', valkey: 'unreachable', postgres: 'connected', worker: 'unknown' },
      counts: {},
      queue: null,
    });
  });
});
