import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobIdFor } from '../../src/queue/enqueue.js';
import { uniquePayload } from '../fixtures/duplicates.js';
import { API_KEY, buildTestApp, jsonHeaders, type TestApp } from './helpers.js';

const URL = '/api/webhook/tive';

describe('POST /api/webhook/tive', () => {
  let testApp: TestApp;
  const post = (payload: unknown, headers: Record<string, string | string[]> = jsonHeaders()) =>
    testApp.app.inject({
      method: 'POST',
      url: URL,
      headers,
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });

  beforeAll(async () => {
    testApp = await buildTestApp();
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  describe('authentication', () => {
    it.each([
      ['a missing key', { 'content-type': 'application/json' }],
      ['a wrong key', jsonHeaders({ 'x-api-key': 'wrong' })],
      ['a repeated key', { 'content-type': 'application/json', 'x-api-key': [API_KEY, API_KEY] }],
    ])('rejects %s with 401', async (_name, headers) => {
      const response = await post(uniquePayload(), headers);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: 'unauthorized' });
    });

    it('answers a malformed body without a key with 401, not 400', async () => {
      const response = await post('{not json', { 'content-type': 'application/json' });
      expect(response.statusCode).toBe(401);
    });
  });

  describe('validation', () => {
    const withLocation = (location: Record<string, unknown>) => {
      const payload = uniquePayload();
      return { ...payload, Location: { ...payload.Location, ...location } };
    };

    it.each<[string, unknown]>([
      ['a schema violation', { ...uniquePayload(), Humidity: { Percentage: 101 } }],
      ['an array body', [uniquePayload()]],
      ['malformed JSON', '{"DeviceId":'],
      ['an empty body', ''],
      ['a fractional WifiAccessPointUsedCount', withLocation({ WifiAccessPointUsedCount: 0.4 })],
      ['a WifiAccessPointUsedCount above the integer column', withLocation({ WifiAccessPointUsedCount: 2147483648 })],
      ['a seconds EntryTimeEpoch', { ...uniquePayload(), EntryTimeEpoch: 1739561246 }],
      ['an EntryTimeEpoch over a day ahead of the server clock', { ...uniquePayload(), EntryTimeEpoch: Date.now() + 2 * 86_400_000 }],
      ['a string where a number is expected', { ...uniquePayload(), Temperature: { Celsius: '10.5' } }],
      ['a missing DeviceId', { ...uniquePayload(), DeviceId: undefined }],
      ['a missing DeviceName', { ...uniquePayload(), DeviceName: undefined }],
      ['a missing Location', { ...uniquePayload(), Location: undefined }],
      ['an empty DeviceId', { ...uniquePayload(), DeviceId: '' }],
      ['an empty DeviceName', { ...uniquePayload(), DeviceName: '' }],
      ['a numeric DeviceId', { ...uniquePayload(), DeviceId: 863257063350583 }],
      ['a numeric DeviceName', { ...uniquePayload(), DeviceName: 571992 }],
      ['a null character in DeviceId', { ...uniquePayload(), DeviceId: '86325706335058\u0000' }],
      ['a null character in DeviceName', { ...uniquePayload(), DeviceName: 'A571\u0000992' }],
      ['a null character in FormattedAddress', withLocation({ FormattedAddress: 'Bronx\u0000, NY' })],
      ['a missing Latitude', withLocation({ Latitude: undefined })],
      ['a missing Longitude', withLocation({ Longitude: undefined })],
      ['an out-of-range Latitude', withLocation({ Latitude: 95 })],
      ['an out-of-range Longitude', withLocation({ Longitude: -200 })],
    ])('rejects %s with 400', async (_name, payload) => {
      const response = await post(payload);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: 'validation_failed', message: expect.any(String) });
    });

    it('accepts fractional accuracy and battery readings', async () => {
      const payload = { ...withLocation({ Accuracy: { Meters: 0.4 } }), Battery: { Percentage: 87.5 } };
      const response = await post(payload);
      expect(response.statusCode).toBe(202);
    });

    it('accepts the largest WifiAccessPointUsedCount the integer column holds', async () => {
      const response = await post(withLocation({ WifiAccessPointUsedCount: 2147483647 }));
      expect(response.statusCode).toBe(202);
    });

    it.each([
      ['an incompressible 12,000-byte', randomBytes(6000).toString('hex')],
      ['a 256-character ASCII', 'A'.repeat(256)],
      ['a 256-character multibyte', '𝄞'.repeat(256)],
    ])('refuses %s DeviceName with 400 before enqueueing', async (_name, name) => {
      const payload = { ...uniquePayload(), DeviceName: name };
      const response = await post(payload);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: 'validation_failed', message: expect.stringContaining('DeviceName') });
      expect(await testApp.app.clients.queue.getJob(jobIdFor(payload))).toBeUndefined();
    });

    it.each([
      ['ASCII', 'A'.repeat(255)],
      ['four-byte', '𝄞'.repeat(255)],
    ])('accepts a 255-character %s DeviceName', async (_name, name) => {
      const response = await post({ ...uniquePayload(), DeviceName: name });
      expect(response.statusCode).toBe(202);
    });

    it('rejects a body over 1 MB with 413', async () => {
      const response = await post({ ...uniquePayload(), EntityName: 'x'.repeat(1_100_000) });
      expect(response.statusCode).toBe(413);
      expect(response.json()).toEqual({ error: 'payload_too_large' });
    });
  });

  describe('content type', () => {
    it.each<[string, Record<string, string>, string]>([
      ['text/plain', { 'content-type': 'text/plain' }, 'hello'],
      ['application/xml', { 'content-type': 'application/xml' }, '<a/>'],
      ['application/vnd.api+json', { 'content-type': 'application/vnd.api+json' }, '{}'],
      ['no Content-Type and an empty body', {}, ''],
      ['no Content-Type and a body', {}, JSON.stringify(uniquePayload())],
    ])('rejects %s with 415', async (_name, headers, payload) => {
      const response = await testApp.app.inject({
        method: 'POST',
        url: URL,
        headers: { 'x-api-key': API_KEY, ...headers },
        payload,
      });
      expect(response.statusCode).toBe(415);
      expect(response.json()).toEqual({ error: 'unsupported_media_type' });
    });

    it('rejects an oversized non-JSON body with 415, not 413', async () => {
      const response = await post('x'.repeat(1_100_000), { 'x-api-key': API_KEY, 'content-type': 'text/plain' });
      expect(response.statusCode).toBe(415);
    });

    it.each(['application/json; charset=utf-8', 'APPLICATION/JSON; CHARSET=UTF-8', 'Application/JSON'])(
      'accepts %s',
      async (contentType) => {
        const response = await post(uniquePayload(), jsonHeaders({ 'content-type': contentType }));
        expect(response.statusCode).toBe(202);
      },
    );

    it('checks the key before the content type', async () => {
      const response = await post('hello', { 'content-type': 'text/plain' });
      expect(response.statusCode).toBe(401);
    });
  });

  describe('enqueue', () => {
    it('accepts a valid payload with 202 and queues the job', async () => {
      const payload = uniquePayload();
      const response = await post(payload);
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ status: 'accepted', job_id: jobIdFor(payload) });
      expect(response.headers['x-request-id']).toEqual(expect.any(String));

      const job = await testApp.app.clients.queue.getJob(jobIdFor(payload));
      expect(job?.data).toEqual(payload);
    });

    it('accepts a redelivery of a queued payload with the same job id', async () => {
      const payload = uniquePayload();
      const first = await post(payload);
      const second = await post(payload);
      expect(second.statusCode).toBe(202);
      expect(second.json().job_id).toBe(first.json().job_id);
    });
  });
});

describe('health endpoints', () => {
  let testApp: TestApp;
  beforeAll(async () => {
    testApp = await buildTestApp();
  });
  afterAll(async () => {
    await testApp.cleanup();
  });

  it('GET /health returns 200', async () => {
    const response = await testApp.app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('GET /ready returns 200 when Valkey answers', async () => {
    const response = await testApp.app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });
  });
});
