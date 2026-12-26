import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createMarkApiKey, requireApiKey } from '../../src/auth/api-key.js';
import { digestEquals, sha256 } from '../../src/lib/crypto.js';
import { webhookRateLimitHook } from '../../src/plugins/rate-limit.js';

describe('digestEquals', () => {
  it('compares digests of keys of any length', () => {
    expect(digestEquals(sha256('key'), sha256('key'))).toBe(true);
    expect(digestEquals(sha256('key'), sha256('other'))).toBe(false);
    expect(digestEquals(sha256('key'), sha256('a much longer key than the expected one'))).toBe(false);
  });
});

const KEY = 'expected-key';

describe('markApiKey', () => {
  async function mark(headers: Record<string, string | string[]>) {
    const app = Fastify();
    app.decorateRequest('authenticated', false);
    app.decorateRequest('apiKeyDigest', null);
    app.get('/', { onRequest: createMarkApiKey(KEY) }, async (request) => ({
      authenticated: request.authenticated,
      digest: request.apiKeyDigest?.toString('hex') ?? null,
    }));
    return (await app.inject({ method: 'GET', url: '/', headers })).json();
  }

  it('authenticates the configured key', async () => {
    expect(await mark({ 'x-api-key': KEY })).toEqual({ authenticated: true, digest: sha256(KEY).toString('hex') });
  });

  it.each([
    ['a wrong key', { 'x-api-key': 'wrong-key!!!' }],
    ['a key of another length', { 'x-api-key': 'x' }],
  ])('rejects %s but keeps its digest', async (_name, headers) => {
    expect(await mark(headers)).toMatchObject({ authenticated: false, digest: expect.any(String) });
  });

  it('marks a missing header unauthenticated with no digest', async () => {
    expect(await mark({})).toEqual({ authenticated: false, digest: null });
  });

  it('never authenticates a repeated header', async () => {
    expect(await mark({ 'x-api-key': ['expected-key', 'expected-key'] })).toMatchObject({ authenticated: false });
  });

  it('marks an array-valued header unauthenticated with no digest', async () => {
    const request = { headers: { 'x-api-key': ['expected-key'] } } as unknown as FastifyRequest;
    await createMarkApiKey(KEY).call({} as FastifyInstance, request, {} as FastifyReply);
    expect(request).toMatchObject({ authenticated: false, apiKeyDigest: null });
  });
});

describe('webhookRateLimitHook', () => {
  it('halts the hook chain when the limiter sent a reply and resolved undefined', async () => {
    const app = Fastify();
    app.decorateRequest('authenticated', false);
    app.decorateRequest('apiKeyDigest', null);
    app.decorate('rateLimit', () => async (_request: unknown, reply: { status(code: number): { send(body: unknown): void } }) => {
      reply.status(429).send({ error: 'rate_limited', retry_after_seconds: 1 });
      return undefined;
    });
    const requireKey = vi.fn(requireApiKey);
    app.get('/', { onRequest: [createMarkApiKey('k'), webhookRateLimitHook(app), requireKey] }, async () => 'ok');

    const response = await app.inject({ method: 'GET', url: '/' });
    expect(response.statusCode).toBe(429);
    expect(requireKey).not.toHaveBeenCalled();
  });
});

describe('localRateLimitHook', () => {
  it('allows max calls per window, then answers 429 until the window passes', async () => {
    const { localRateLimitHook } = await import('../../src/plugins/rate-limit.js');
    let clock = 0;
    const hook = localRateLimitHook(2, 1000, () => clock);
    const reply = () => {
      const r = { statusCode: 200, status: (code: number) => ((r.statusCode = code), r), header: () => r, send: () => r };
      return r;
    };
    const run = async () => {
      const r = reply();
      await hook({} as never, r as never);
      return r.statusCode;
    };
    expect([await run(), await run(), await run()]).toEqual([200, 200, 429]);
    clock = 1000;
    expect(await run()).toBe(200);
  });
});

describe('parseMemoryInfo', () => {
  it('reads used and max memory from INFO memory', async () => {
    const { parseMemoryInfo } = await import('../../src/routes/pipeline.js');
    expect(parseMemoryInfo('# Memory\r\nused_memory:900\r\nused_memory_human:900B\r\nmaxmemory:1000\r\n')).toEqual({
      used_bytes: 900,
      max_bytes: 1000,
      used_ratio: 0.9,
    });
    expect(parseMemoryInfo('used_memory:500\r\nmaxmemory:0\r\n')).toEqual({ used_bytes: 500, max_bytes: null, used_ratio: null });
    expect(parseMemoryInfo('garbage')).toBeNull();
  });
});

describe('localFailedAuthLimitHook', () => {
  const reply = () => {
    const r = { statusCode: 200, status: (code: number) => ((r.statusCode = code), r), header: () => r, send: () => r };
    return r;
  };
  const run = async (hook: (request: never, reply: never) => Promise<unknown>, request: object) => {
    const r = reply();
    await hook(request as never, r as never);
    return r.statusCode;
  };

  it('throttles unauthenticated requests per IP, and never counts or blocks a valid key', async () => {
    const { localFailedAuthLimitHook } = await import('../../src/plugins/rate-limit.js');
    let clock = 0;
    const hook = localFailedAuthLimitHook(2, 1000, { now: () => clock });
    const guesser = { ip: '1.1.1.1', authenticated: false };
    expect([await run(hook, guesser), await run(hook, guesser), await run(hook, guesser)]).toEqual([200, 200, 429]);
    expect(await run(hook, { ip: '2.2.2.2', authenticated: false })).toBe(200);
    expect(await run(hook, { ip: '1.1.1.1', authenticated: true })).toBe(200);
    clock = 1000;
    expect(await run(hook, guesser)).toBe(200);
  });

  it('caps the table by dropping the oldest address', async () => {
    const { localFailedAuthLimitHook } = await import('../../src/plugins/rate-limit.js');
    const hook = localFailedAuthLimitHook(1, 60_000, { maxEntries: 2, now: () => 0 });
    await run(hook, { ip: 'a', authenticated: false });
    await run(hook, { ip: 'b', authenticated: false });
    await run(hook, { ip: 'c', authenticated: false });
    expect(await run(hook, { ip: 'a', authenticated: false })).toBe(200);
    expect(await run(hook, { ip: 'c', authenticated: false })).toBe(429);
  });
});
