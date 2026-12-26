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

/** Reads and replays get their own bucket per key, so job-status polling can't spend the webhook's quota. */
export function inspectRateLimitHook(fastify: FastifyInstance) {
  return rateLimitHook(fastify, (request) =>
    request.authenticated && request.apiKeyDigest
      ? `inspect-key:${request.apiKeyDigest.toString('hex')}`
      : `inspect-ip:${request.ip}`,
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

/**
 * A fixed-window limit kept in this process, for routes that must still answer while Valkey is down (the pipeline
 * health view). It runs after the key check, so only callers with the key spend it.
 */
export function localRateLimitHook(max: number, windowMs: number, now: () => number = Date.now) {
  let windowStart = now();
  let used = 0;
  return async (_request: FastifyRequest, reply: FastifyReply) => {
    if (now() - windowStart >= windowMs) {
      windowStart = now();
      used = 0;
    }
    used += 1;
    if (used > max) {
      const retryAfter = Math.ceil((windowStart + windowMs - now()) / 1000);
      return reply.status(429).header('retry-after', String(retryAfter)).send({ error: 'rate_limited' });
    }
  };
}

/**
 * Throttles requests without a valid key per IP, in this process, for routes that can't use the Valkey limiter.
 * Runs before the key check, so key guessing there is as slow as on the other routes. The table is capped: when
 * it is full, the oldest entry is dropped, so a flood of addresses can't grow it without bound.
 */
export function localFailedAuthLimitHook(
  max: number,
  windowMs: number,
  { maxEntries = 10_000, now = Date.now }: { maxEntries?: number; now?: () => number } = {},
) {
  const attempts = new Map<string, { windowStart: number; used: number }>();
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.authenticated) return;
    const at = now();
    let entry = attempts.get(request.ip);
    if (!entry || at - entry.windowStart >= windowMs) {
      attempts.delete(request.ip);
      if (attempts.size >= maxEntries) attempts.delete(attempts.keys().next().value!);
      entry = { windowStart: at, used: 0 };
      attempts.set(request.ip, entry);
    }
    entry.used += 1;
    if (entry.used > max) {
      const retryAfter = Math.ceil((entry.windowStart + windowMs - at) / 1000);
      return reply.status(429).header('retry-after', String(retryAfter)).send({ error: 'rate_limited' });
    }
  };
}
