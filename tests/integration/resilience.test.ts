import { ReplyError } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TiveQueue } from '../../src/queue/tive-queue.js';
import { uniquePayload } from '../fixtures/duplicates.js';
import { buildTestApp, jsonHeaders, QUEUE_UI_PASSWORD, QUEUE_UI_USER, type TestApp } from './helpers.js';

const URL = '/api/webhook/tive';
const RATE_LIMIT_MAX = 3;

function expectRateLimited(response: Awaited<ReturnType<TestApp['app']['inject']>>) {
  expect(response.statusCode).toBe(429);
  expect(response.json()).toEqual({ error: 'rate_limited', retry_after_seconds: expect.any(Number) });
  expect(response.json().retry_after_seconds).toBeGreaterThan(0);
  expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
  expect(response.headers['x-ratelimit-limit']).toBe(String(RATE_LIMIT_MAX));
  expect(response.headers['x-ratelimit-remaining']).toBe('0');
  expect(response.headers['x-ratelimit-reset']).toEqual(expect.any(String));
}

describe('rate limiting through the real plugin and Valkey store', () => {
  let testApp: TestApp;
  beforeEach(async () => {
    testApp = await buildTestApp({ RATE_LIMIT_MAX: String(RATE_LIMIT_MAX) });
  });
  afterEach(async () => {
    await testApp.cleanup();
  });

  it('limits an authenticated key bucket with 429', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      const response = await testApp.app.inject({ method: 'POST', url: URL, headers: jsonHeaders(), payload: '{}' });
      expect(response.statusCode).toBe(400);
    }
    expectRateLimited(
      await testApp.app.inject({ method: 'POST', url: URL, headers: jsonHeaders(), payload: JSON.stringify(uniquePayload()) }),
    );
  });

  it('limits an unauthenticated IP bucket with 429 before 401', async () => {
    const headers = { 'content-type': 'text/plain' };
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      const response = await testApp.app.inject({ method: 'POST', url: URL, headers, payload: 'x' });
      expect(response.statusCode).toBe(401);
    }
    expectRateLimited(await testApp.app.inject({ method: 'POST', url: URL, headers, payload: 'x' }));
  });

  it('buckets wrong keys by IP, not by key digest', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      await testApp.app.inject({ method: 'POST', url: URL, headers: jsonHeaders({ 'x-api-key': `wrong-${i}` }), payload: '{}' });
    }
    expectRateLimited(
      await testApp.app.inject({ method: 'POST', url: URL, headers: jsonHeaders({ 'x-api-key': 'wrong-again' }), payload: '{}' }),
    );
  });

  it('answers a rate-limited text/plain request with 429, not 415', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      await testApp.app.inject({ method: 'POST', url: URL, headers: jsonHeaders(), payload: '{}' });
    }
    const response = await testApp.app.inject({
      method: 'POST',
      url: URL,
      headers: jsonHeaders({ 'content-type': 'text/plain' }),
      payload: 'x',
    });
    expect(response.statusCode).toBe(429);
  });

  it('does not limit /health or /ready', async () => {
    for (let i = 0; i <= RATE_LIMIT_MAX; i++) {
      expect((await testApp.app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      expect((await testApp.app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
    }
  });
});

describe('Valkey unavailable', () => {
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

  it('answers the webhook with 503', async () => {
    const response = await testApp.app.inject({
      method: 'POST',
      url: URL,
      headers: jsonHeaders(),
      payload: JSON.stringify(uniquePayload()),
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'service_unavailable' });
  });

  it('answers /ready with 503', async () => {
    const response = await testApp.app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable', checks: { valkey: 'down' } });
  });

  it("survives 'error' events on the queue and clients", () => {
    const { queue, rateLimitClient, queueConnection, readinessClient } = testApp.app.clients;
    const error = new Error('connect ECONNREFUSED');
    expect(() => queue.emit('error', error)).not.toThrow();
    for (const client of [rateLimitClient, queueConnection, readinessClient]) {
      expect(() => client.emit('error', error)).not.toThrow();
    }
  });
});

describe('enqueue failures', () => {
  const apps: TestApp[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((testApp) => testApp.cleanup()));
  });

  async function postWithQueue(queue: Partial<TiveQueue>) {
    const testApp = await buildTestApp({}, { queue: { close: async () => {}, on: () => queue, ...queue } as unknown as TiveQueue });
    apps.push(testApp);
    return testApp.app.inject({ method: 'POST', url: URL, headers: jsonHeaders(), payload: JSON.stringify(uniquePayload()) });
  }

  it('answers an OOM reply from Valkey with 503', async () => {
    const response = await postWithQueue({
      getJob: async () => undefined,
      add: async () => {
        throw new ReplyError("OOM command not allowed when used memory > 'maxmemory'.");
      },
    });
    expect(response.statusCode).toBe(503);
  });

  it('answers a hung enqueue with 503 within the command timeout', async () => {
    const started = Date.now();
    const response = await postWithQueue({ getJob: () => new Promise(() => {}) });
    expect(response.statusCode).toBe(503);
    expect(Date.now() - started).toBeLessThan(1000 + 1500);
  });

  it('answers a programming error with 500', async () => {
    const response = await postWithQueue({
      getJob: async () => {
        throw new TypeError('queue.getJob is broken');
      },
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
  });
});

describe('readiness timeout', () => {
  it('does not leak a ping that rejects after the timeout', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const readinessClient = {
      status: 'end',
      ping: () => new Promise((_, reject) => setTimeout(() => reject(new Error('Connection is closed.')), 1500)),
      disconnect: () => {},
      on: () => readinessClient,
      once: () => readinessClient,
      off: () => readinessClient,
    };
    const testApp = await buildTestApp({}, { readinessClient: readinessClient as never });
    const response = await testApp.app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(503);
    await new Promise((resolve) => setTimeout(resolve, 1700));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    await testApp.cleanup();
  });
});

describe('/admin/queues', () => {
  let testApp: TestApp;
  beforeAll(async () => {
    testApp = await buildTestApp({ QUEUE_UI_ENABLED: 'true' });
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  it('requires Basic credentials and keeps the challenge header', async () => {
    const response = await testApp.app.inject({ method: 'GET', url: '/admin/queues' });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toContain('Basic realm="iot-api-queues"');
  });

  it('rejects wrong credentials', async () => {
    const authorization = `Basic ${Buffer.from(`${QUEUE_UI_USER}:wrong`).toString('base64')}`;
    const response = await testApp.app.inject({ method: 'GET', url: '/admin/queues', headers: { authorization } });
    expect(response.statusCode).toBe(401);
  });

  it('serves the dashboard at /admin/queues with credentials', async () => {
    const authorization = `Basic ${Buffer.from(`${QUEUE_UI_USER}:${QUEUE_UI_PASSWORD}`).toString('base64')}`;
    const response = await testApp.app.inject({ method: 'GET', url: '/admin/queues', headers: { authorization } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toContain("script-src 'self'");
  });

  it.each([
    ['no credentials', {}],
    ['wrong credentials', { authorization: `Basic ${Buffer.from(`${QUEUE_UI_USER}:wrong`).toString('base64')}` }],
  ])('refuses queue data and job actions with %s', async (_name, headers) => {
    const data = await testApp.app.inject({ method: 'GET', url: '/admin/queues/api/queues', headers });
    expect(data.statusCode).toBe(401);
    const pause = await testApp.app.inject({
      method: 'PUT',
      url: `/admin/queues/api/queues/${testApp.queueName}/pause`,
      headers,
    });
    expect(pause.statusCode).toBe(401);
    expect(await testApp.app.clients.queue.isPaused()).toBe(false);
  });

  it('serves queue data and applies a job action with credentials', async () => {
    const authorization = `Basic ${Buffer.from(`${QUEUE_UI_USER}:${QUEUE_UI_PASSWORD}`).toString('base64')}`;
    const data = await testApp.app.inject({ method: 'GET', url: '/admin/queues/api/queues', headers: { authorization } });
    expect(data.statusCode).toBe(200);
    expect(data.json().queues.map((queue: { name: string }) => queue.name)).toContain(testApp.queueName);

    const pause = await testApp.app.inject({
      method: 'PUT',
      url: `/admin/queues/api/queues/${testApp.queueName}/pause`,
      headers: { authorization },
    });
    expect(pause.statusCode).toBe(200);
    expect(await testApp.app.clients.queue.isPaused()).toBe(true);
  });
});

describe('/admin/queues read-only', () => {
  let testApp: TestApp;
  beforeAll(async () => {
    testApp = await buildTestApp({ QUEUE_UI_ENABLED: 'true', QUEUE_UI_READ_ONLY: 'true' });
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  it('serves queue data but refuses job actions', async () => {
    const authorization = `Basic ${Buffer.from(`${QUEUE_UI_USER}:${QUEUE_UI_PASSWORD}`).toString('base64')}`;
    const data = await testApp.app.inject({ method: 'GET', url: '/admin/queues/api/queues', headers: { authorization } });
    expect(data.statusCode).toBe(200);
    const queue = data.json().queues.find((q: { name: string }) => q.name === testApp.queueName);
    expect(queue.readOnlyMode).toBe(true);

    const pause = await testApp.app.inject({
      method: 'PUT',
      url: `/admin/queues/api/queues/${testApp.queueName}/pause`,
      headers: { authorization },
    });
    expect(pause.statusCode).toBe(405);
    expect(await testApp.app.clients.queue.isPaused()).toBe(false);
  });
});

describe('/admin/queues attempt limit', () => {
  const basic = (password: string) => ({
    authorization: `Basic ${Buffer.from(`${QUEUE_UI_USER}:${password}`).toString('base64')}`,
  });
  let testApp: TestApp;
  beforeEach(async () => {
    testApp = await buildTestApp({ QUEUE_UI_ENABLED: 'true', RATE_LIMIT_MAX: String(RATE_LIMIT_MAX) });
  });
  afterEach(async () => {
    await testApp.cleanup();
  });

  it('limits wrong-password attempts with 429 before checking credentials', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      const response = await testApp.app.inject({ method: 'GET', url: '/admin/queues', headers: basic(`wrong-${i}`) });
      expect(response.statusCode).toBe(401);
    }
    expectRateLimited(
      await testApp.app.inject({ method: 'GET', url: '/admin/queues', headers: basic(QUEUE_UI_PASSWORD) }),
    );
  });

  it('serves authenticated requests within the limit', async () => {
    const response = await testApp.app.inject({ method: 'GET', url: '/admin/queues', headers: basic(QUEUE_UI_PASSWORD) });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-ratelimit-remaining']).toBe(String(RATE_LIMIT_MAX - 1));
  });

  it('keeps its bucket apart from the webhook and leaves health unlimited', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      await testApp.app.inject({ method: 'GET', url: '/admin/queues', headers: basic('wrong') });
    }
    const webhook = await testApp.app.inject({
      method: 'POST',
      url: URL,
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(webhook.statusCode).toBe(401);
    expect((await testApp.app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });
});

describe('/admin/queues when disabled', () => {
  let testApp: TestApp;
  beforeAll(async () => {
    testApp = await buildTestApp({ QUEUE_UI_ENABLED: 'false' });
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  it.each(['/admin/queues', '/admin/queues/api/queues'])('does not serve %s, even with credentials', async (url) => {
    const authorization = `Basic ${Buffer.from(`${QUEUE_UI_USER}:${QUEUE_UI_PASSWORD}`).toString('base64')}`;
    const response = await testApp.app.inject({ method: 'GET', url, headers: { authorization } });
    expect(response.statusCode).toBe(404);
  });

  it('does not accept administrative job actions', async () => {
    const response = await testApp.app.inject({
      method: 'PUT',
      url: `/admin/queues/api/queues/${testApp.queueName}/retry/failed`,
    });
    expect(response.statusCode).toBe(404);
  });
});
