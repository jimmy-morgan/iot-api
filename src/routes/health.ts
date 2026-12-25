import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { withTimeout } from '../lib/timeout.js';

export interface HealthOptions {
  readinessClient: Redis;
  timeoutMs: number;
}

export async function healthRoutes(fastify: FastifyInstance, options: HealthOptions): Promise<void> {
  fastify.get('/health', { schema: { tags: ['health'], summary: 'Liveness: always 200' } }, async () => ({
    status: 'ok',
  }));

  fastify.get(
    '/ready',
    { schema: { tags: ['health'], summary: 'Readiness: 200 when Valkey answers, else 503' } },
    async (_request, reply) => {
      try {
        await withTimeout(options.readinessClient.ping(), options.timeoutMs);
        return { status: 'ready' };
      } catch {
        return reply.status(503).send({ status: 'unavailable', checks: { valkey: 'down' } });
      }
    },
  );
}
