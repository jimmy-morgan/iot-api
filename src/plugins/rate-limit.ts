import fastifyRateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { isValkeyUnavailable, RateLimitedError, ServiceUnavailableError } from '../lib/errors.js';

export interface RateLimitOptions {
  redis: Redis;
  nameSpace: string;
  max: number;
  timeWindow: number;
}

// Called on the root instance (not through a child `register`) so `fastify.rateLimit` is visible to the routes.
export async function registerRateLimit(app: FastifyInstance, options: RateLimitOptions): Promise<void> {
  await app.register(fastifyRateLimit, {
    ...options,
    global: false,
    skipOnError: false,
    // The plugin throws what this returns, so it must be an error carrying the status.
    errorResponseBuilder: (_request, context) =>
      new RateLimitedError(context.statusCode, Math.ceil(context.ttl / 1000)),
  });
}

function hasClientErrorStatus(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500;
}

export function webhookRateLimitHook(fastify: FastifyInstance) {
  // Only a valid key gets its own bucket; wrong keys share the caller's IP bucket.
  return rateLimitHook(fastify, (request) =>
    request.authenticated && request.apiKeyDigest ? `key:${request.apiKeyDigest.toString('hex')}` : `ip:${request.ip}`,
  );
}

// Runs before Basic auth, so every dashboard request, including a password guess, spends the caller's IP bucket.
export function queueUiRateLimitHook(fastify: FastifyInstance) {
  return rateLimitHook(fastify, (request) => `queue-ui-ip:${request.ip}`);
}

function rateLimitHook(fastify: FastifyInstance, keyGenerator: (request: FastifyRequest) => string) {
  const inner = fastify.rateLimit({ keyGenerator });

  return async function rateLimit(request: FastifyRequest, reply: FastifyReply) {
    try {
      await inner.call(fastify, request, reply);
    } catch (err) {
      if (hasClientErrorStatus(err)) throw err;
      if (isValkeyUnavailable(err)) throw new ServiceUnavailableError({ cause: err });
      throw err;
    }
    if (reply.sent) return reply;
  };
}
