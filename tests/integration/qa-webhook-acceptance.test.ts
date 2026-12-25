import { createHash } from 'node:crypto';
import { Worker, type Job } from 'bullmq';
import { ReplyError } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from '../../src/lib/valkey.js';
import type { TiveQueue } from '../../src/queue/tive-queue.js';
import type { TivePayload } from '../../src/transform/types.js';
import { uniquePayload } from '../fixtures/duplicates.js';
import {
  API_KEY,
  buildTestApp,
  jsonHeaders,
  QUEUE_UI_PASSWORD,
  QUEUE_UI_USER,
  testApiConfig,
  type TestApp,
} from './helpers.js';

const URL = '/api/webhook/tive';

const hex = (value: string) => createHash('sha256').update(value).digest('hex');
const expectedJobId = (payload: TivePayload) =>
  `tive-${hex(`${payload.DeviceId}|${payload.EntryTimeEpoch}|${hex(JSON.stringify(payload))}`)}`;

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

function post(testApp: TestApp, payload: unknown, headers: Record<string, string | string[]> = jsonHeaders()) {
  return testApp.app.inject({
    method: 'POST',
    url: URL,
    headers,
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

describe('webhook acceptance', () => {
  let testApp: TestApp;
  beforeAll(async () => {
    testApp = await buildTestApp();
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  it('TC-1: queues a valid payload under its deterministic job id with the retry and retention options', async () => {
    const payload = uniquePayload();
    const response = await post(testApp, payload);

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: 'accepted', job_id: expectedJobId(payload) });
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    const job = await testApp.app.clients.queue.getJob(expectedJobId(payload));
    expect(job?.data).toEqual(payload);
    expect(job?.opts).toMatchObject({
      attempts: 6,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: { count: 1000, age: 86400 },
      removeOnFail: { count: 5000, age: 604800 },
    });
  });

  it('TC-2: refuses missing, wrong, same-length and repeated keys with 401, before reading the body', async () => {
    const sameLength = 'x'.repeat(API_KEY.length);
    const cases: Record<string, string | string[]>[] = [
      { 'content-type': 'application/json' },
      jsonHeaders({ 'x-api-key': 'wrong' }),
      jsonHeaders({ 'x-api-key': sameLength }),
      { 'content-type': 'application/json', 'x-api-key': [API_KEY, API_KEY] },
    ];
    for (const headers of cases) {
      const response = await post(testApp, uniquePayload(), headers);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: 'unauthorized' });
    }

    const malformed = await post(testApp, '{"DeviceId":', { 'content-type': 'application/json' });
    expect(malformed.statusCode).toBe(401);
  });

  it('TC-3: rejects invalid payloads with 400 and accepts zero coordinates', async () => {
    const payload = uniquePayload();
    const invalid: unknown[] = [
      [uniquePayload()],
      '{"DeviceId":',
      '',
      { ...uniquePayload(), EntryTimeEpoch: 1739561246 },
      { ...uniquePayload(), Location: { ...payload.Location, Latitude: 90.5 } },
      { ...uniquePayload(), Location: { ...payload.Location, Longitude: undefined } },
      { ...uniquePayload(), Temperature: { Celsius: '10.5' } },
      { ...uniquePayload(), DeviceId: undefined },
    ];
    for (const body of invalid) {
      const response = await post(testApp, body);
      expect(response.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(response.json()).toMatchObject({ error: 'validation_failed', message: expect.any(String) });
    }

    const zero = await post(testApp, { ...uniquePayload(), Location: { ...payload.Location, Latitude: 0, Longitude: 0 } });
    expect(zero.statusCode).toBe(202);
  });

  it('TC-4: answers non-JSON media types with 415 after the key check and accepts JSON with parameters', async () => {
    const refused: [Record<string, string>, string][] = [
      [{ 'content-type': 'text/plain' }, 'hello'],
      [{ 'content-type': 'application/xml' }, '<a/>'],
      [{ 'content-type': 'application/vnd.api+json' }, JSON.stringify(uniquePayload())],
      [{}, ''],
      [{}, JSON.stringify(uniquePayload())],
    ];
    for (const [headers, payload] of refused) {
      const response = await post(testApp, payload, { 'x-api-key': API_KEY, ...headers });
      expect(response.statusCode).toBe(415);
      expect(response.json()).toEqual({ error: 'unsupported_media_type' });
    }

    for (const contentType of ['application/json; charset=utf-8', 'APPLICATION/JSON; CHARSET=UTF-8']) {
      const response = await post(testApp, uniquePayload(), jsonHeaders({ 'content-type': contentType }));
      expect(response.statusCode).toBe(202);
    }

    const unauthenticated = await post(testApp, 'hello', { 'content-type': 'text/plain' });
    expect(unauthenticated.statusCode).toBe(401);
  });

  it('TC-9: limits the body to 1 MB and sends security headers', async () => {
    const tooLarge = await post(testApp, { ...uniquePayload(), EntityName: 'x'.repeat(1_100_000) });
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json()).toEqual({ error: 'payload_too_large' });

    const health = await testApp.app.inject({ method: 'GET', url: '/health' });
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.headers['content-security-policy']).toContain("default-src 'self'");
  });
});

describe('TC-5: rate limiting', () => {
  const MAX = 2;
  let testApp: TestApp;
  beforeAll(async () => {
    testApp = await buildTestApp({ RATE_LIMIT_MAX: String(MAX) });
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  function expect429(response: Awaited<ReturnType<typeof post>>) {
    expect(response.statusCode).toBe(429);
    const body = response.json();
    expect(body).toEqual({ error: 'rate_limited', retry_after_seconds: expect.any(Number) });
    expect(body.retry_after_seconds).toBeGreaterThan(0);
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
  }

  it('TC-5: answers an exhausted key bucket with 429, an unauthenticated flood with 429 before 401, and never limits /health', async () => {
    for (let i = 0; i < MAX; i++) expect((await post(testApp, uniquePayload())).statusCode).toBe(202);
    expect429(await post(testApp, uniquePayload()));

    const noKey = { 'content-type': 'application/json' };
    for (let i = 0; i < MAX; i++) expect((await post(testApp, uniquePayload(), noKey)).statusCode).toBe(401);
    expect429(await post(testApp, uniquePayload(), noKey));

    for (let i = 0; i <= MAX; i++) {
      expect((await testApp.app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    }
  });
});

describe('TC-6: Valkey unavailable', () => {
  let testApp: TestApp;
  beforeAll(async () => {
    testApp = await buildTestApp(
      { VALKEY_URL: 'redis://127.0.0.1:1', VALKEY_CONNECT_TIMEOUT_MS: '200', VALKEY_COMMAND_TIMEOUT_MS: '300' },
      {},
      { waitForValkey: false },
    );
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  it('TC-6: fails closed with 503 on the webhook and reports /ready as 503', async () => {
    const webhook = await post(testApp, uniquePayload());
    expect(webhook.statusCode).toBe(503);
    expect(webhook.json()).toEqual({ error: 'service_unavailable' });

    const ready = await testApp.app.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: 'unavailable', checks: { valkey: 'down' } });

    const health = await testApp.app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
  });
});

describe('TC-7: enqueue failures', () => {
  const apps: TestApp[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((testApp) => testApp.cleanup()));
  });

  async function withQueue(queue: Partial<TiveQueue>) {
    const testApp = await buildTestApp({}, { queue: { close: async () => {}, on: () => queue, ...queue } as unknown as TiveQueue });
    apps.push(testApp);
    return post(testApp, uniquePayload());
  }

  it('TC-7: maps a Valkey failure during enqueue to 503 and a programming error to 500', async () => {
    const oom = await withQueue({
      getJob: async () => undefined,
      add: async () => {
        throw new ReplyError("OOM command not allowed when used memory > 'maxmemory'.");
      },
    });
    expect(oom.statusCode).toBe(503);
    expect(oom.json()).toEqual({ error: 'service_unavailable' });

    const bug = await withQueue({
      getJob: async () => {
        throw new TypeError('boom');
      },
    });
    expect(bug.statusCode).toBe(500);
    expect(bug.json()).toEqual({ error: 'internal_error' });
  });
});

describe('TC-8: redeliveries', () => {
  let testApp: TestApp;
  beforeAll(async () => {
    testApp = await buildTestApp({ JOB_ATTEMPTS: '1', JOB_BACKOFF_MS: '1' });
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  it('TC-8: requeues a redelivered failed job and treats a redelivered completed job as a no-op', async () => {
    const failing = uniquePayload({ DeviceName: 'qa-fail' });
    const passing = uniquePayload();
    const connection = createValkeyClient(testApiConfig(), 'worker', { warn: () => {} });
    await waitUntilReady(connection, 5000);
    const settled = new Map<string, () => void>();
    const done = (id: string) => new Promise<void>((resolve) => settled.set(id, resolve));
    const failed = done(expectedJobId(failing));
    const completed = done(expectedJobId(passing));
    const worker = new Worker(
      testApp.queueName,
      async (job: Job<TivePayload>) => {
        if (job.data.DeviceName === 'qa-fail') throw new Error('database down');
        return { status: 'stored' };
      },
      { connection },
    );
    worker.on('failed', (job) => job && settled.get(job.id!)?.());
    worker.on('completed', (job) => settled.get(job.id!)?.());
    try {
      expect((await post(testApp, failing)).statusCode).toBe(202);
      expect((await post(testApp, passing)).statusCode).toBe(202);
      await Promise.all([failed, completed]);
    } finally {
      await worker.close();
      await closeValkeyClient(connection);
    }

    const { queue } = testApp.app.clients;
    expect(await (await queue.getJob(expectedJobId(failing)))!.getState()).toBe('failed');

    const retried = await post(testApp, failing);
    expect(retried.statusCode).toBe(202);
    expect(retried.json()).toEqual({ status: 'accepted', job_id: expectedJobId(failing) });
    const requeued = (await queue.getJob(expectedJobId(failing)))!;
    expect(await requeued.getState()).toBe('waiting');
    expect(requeued.attemptsMade).toBe(0);

    const again = await post(testApp, passing);
    expect(again.statusCode).toBe(202);
    expect(again.json()).toEqual({ status: 'accepted', job_id: expectedJobId(passing) });
    expect(await (await queue.getJob(expectedJobId(passing)))!.getState()).toBe('completed');
  });
});

describe('TC-10: queue dashboard', () => {
  const apps: TestApp[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((testApp) => testApp.cleanup()));
  });

  it('TC-10: serves Bull Board at /admin/queues only with the configured Basic credentials, without the API key', async () => {
    const testApp = await buildTestApp({ QUEUE_UI_ENABLED: 'true' });
    apps.push(testApp);
    const get = (headers: Record<string, string> = {}) =>
      testApp.app.inject({ method: 'GET', url: '/admin/queues', headers });

    const anonymous = await get();
    expect(anonymous.statusCode).toBe(401);
    // @fastify/basic-auth appends `, charset="UTF-8"` (utf8 is on by default); the realm is what must survive.
    expect(anonymous.headers['www-authenticate']).toMatch(/^Basic realm="iot-api-queues"(, charset="UTF-8")?$/);

    expect((await get({ authorization: basic(QUEUE_UI_USER, 'wrong') })).statusCode).toBe(401);
    expect((await get({ authorization: basic('someone', QUEUE_UI_PASSWORD) })).statusCode).toBe(401);

    const allowed = await get({ authorization: basic(QUEUE_UI_USER, QUEUE_UI_PASSWORD) });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers['content-type']).toContain('text/html');
    expect(allowed.headers['content-security-policy']).toContain('https://fonts.googleapis.com');
  });

  it('TC-10: does not serve /admin/queues when the dashboard is disabled', async () => {
    const testApp = await buildTestApp({ QUEUE_UI_ENABLED: 'false' });
    apps.push(testApp);
    const response = await testApp.app.inject({
      method: 'GET',
      url: '/admin/queues',
      headers: { authorization: basic(QUEUE_UI_USER, QUEUE_UI_PASSWORD) },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('TC-11: graceful close', () => {
  it('TC-11: stops listening and closes every Valkey client when the app closes', async () => {
    const testApp = await buildTestApp();
    const { rateLimitClient, queueConnection, readinessClient } = testApp.app.clients;
    const address = await testApp.app.listen({ host: '127.0.0.1', port: 0 });
    expect((await fetch(`${address}/health`)).status).toBe(200);

    await testApp.cleanup();

    for (const client of [rateLimitClient, queueConnection, readinessClient]) {
      await expect.poll(() => client.status).toBe('end');
    }
    await expect(fetch(`${address}/health`)).rejects.toThrow();
  });
});
