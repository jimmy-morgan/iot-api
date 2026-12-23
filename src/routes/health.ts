import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { withTimeout } from '../lib/timeout.js';

export interface HealthOptions {
  readinessClient: Redis;
  timeoutMs: number;
}

export async function healthRoutes(fastify: FastifyInstance, options: HealthOptions): Promise<void> {
  fastify.get('/health', async () => ({ status: 'ok' }));

  fastify.get('/ready', async (_request, reply) => {
    try {
      await withTimeout(options.readinessClient.ping(), options.timeoutMs);
      return { status: 'ready' };
    } catch {
      return reply.status(503).send({ status: 'unavailable', checks: { valkey: 'down' } });
    }
  });
}
