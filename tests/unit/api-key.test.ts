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

const KEYS = [
  { label: 'tive', key: 'expected-key' },
  { label: 'sender', key: 'sender-key' },
];

describe('markApiKey', () => {
  async function mark(headers: Record<string, string | string[]>) {
    const app = Fastify();
    app.decorateRequest('authenticated', false);
    app.decorateRequest('apiKeyDigest', null);
    app.decorateRequest('apiKeyLabel', null);
    app.get('/', { onRequest: createMarkApiKey(KEYS) }, async (request) => ({
      authenticated: request.authenticated,
      digest: request.apiKeyDigest?.toString('hex') ?? null,
      label: request.apiKeyLabel,
    }));
    return (await app.inject({ method: 'GET', url: '/', headers })).json();
  }

  it.each([
    ['expected-key', 'tive'],
    ['sender-key', 'sender'],
  ])('authenticates %s and names it %s', async (key, label) => {
    expect(await mark({ 'x-api-key': key })).toEqual({
      authenticated: true,
      digest: sha256(key).toString('hex'),
      label,
    });
  });

  it.each([
    ['a wrong key', { 'x-api-key': 'wrong-key!!!' }],
    ['a key of another length', { 'x-api-key': 'x' }],
  ])('rejects %s but keeps its digest', async (_name, headers) => {
    expect(await mark(headers)).toMatchObject({ authenticated: false, digest: expect.any(String) });
  });

  it('marks a missing header unauthenticated with no digest', async () => {
    expect(await mark({})).toEqual({ authenticated: false, digest: null, label: null });
  });

  it('never authenticates a repeated header', async () => {
    expect(await mark({ 'x-api-key': ['expected-key', 'expected-key'] })).toMatchObject({ authenticated: false });
  });

  it('marks an array-valued header unauthenticated with no digest', async () => {
    const request = { headers: { 'x-api-key': ['expected-key'] } } as unknown as FastifyRequest;
    await createMarkApiKey(KEYS).call({} as FastifyInstance, request, {} as FastifyReply);
    expect(request).toMatchObject({ authenticated: false, apiKeyDigest: null, apiKeyLabel: null });
  });
});

describe('webhookRateLimitHook', () => {
  it('halts the hook chain when the limiter sent a reply and resolved undefined', async () => {
    const app = Fastify();
    app.decorateRequest('authenticated', false);
    app.decorateRequest('apiKeyDigest', null);
    app.decorateRequest('apiKeyLabel', null);
    app.decorate('rateLimit', () => async (_request: unknown, reply: { status(code: number): { send(body: unknown): void } }) => {
      reply.status(429).send({ error: 'rate_limited', retry_after_seconds: 1 });
      return undefined;
    });
    const requireKey = vi.fn(requireApiKey);
    app.get('/', { onRequest: [createMarkApiKey([{ label: 'tive', key: 'k' }]), webhookRateLimitHook(app), requireKey] }, async () => 'ok');

    const response = await app.inject({ method: 'GET', url: '/' });
    expect(response.statusCode).toBe(429);
    expect(requireKey).not.toHaveBeenCalled();
  });
});
