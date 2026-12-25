import fastifyBasicAuth from '@fastify/basic-auth';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { FastifyAdapter } from '@bull-board/fastify';
import type { FastifyError, FastifyInstance } from 'fastify';
import { digestEquals, sha256 } from '../lib/crypto.js';
import { errorHandler } from '../lib/errors.js';
import type { TiveQueue } from '../queue/tive-queue.js';
import { queueUiRateLimitHook } from './rate-limit.js';

export const QUEUE_UI_PATH = '/admin/queues';

export interface QueueUiOptions {
  user: string;
  password: string;
  queue: TiveQueue;
  /** Shows jobs without retry, delete, clean or pause; Bull Board refuses those actions server-side with 405. */
  readOnly?: boolean;
}

// Bull Board loads its own scripts and styles plus Google Fonts; inline styles come from its loader markup.
const QUEUE_UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');

// Registered with `{ prefix: QUEUE_UI_PATH }`: Bull Board routes bind relative to the prefix.
export async function queueUi(fastify: FastifyInstance, options: QueueUiOptions): Promise<void> {
  const expectedUser = sha256(options.user);
  const expectedPassword = sha256(options.password);

  await fastify.register(fastifyBasicAuth, {
    authenticate: { realm: 'iot-api-queues' },
    validate: async (user, password) => {
      const userMatches = digestEquals(sha256(user), expectedUser);
      const passwordMatches = digestEquals(sha256(password), expectedPassword);
      if (!(userMatches && passwordMatches)) throw new Error('invalid credentials');
    },
  });
  const rateLimit = queueUiRateLimitHook(fastify);
  // Bull Board's routes carry their own error handler, which would replace the contract's 429 and 503 bodies.
  fastify.addHook('onRequest', async (request, reply) => {
    try {
      return await rateLimit(request, reply);
    } catch (err) {
      return errorHandler(err as FastifyError, request, reply);
    }
  });
  fastify.addHook('onRequest', fastify.basicAuth);
  fastify.addHook('onSend', async (_request, reply) => {
    reply.header('content-security-policy', QUEUE_UI_CSP);
  });

  const serverAdapter = new FastifyAdapter().setBasePath(QUEUE_UI_PATH);
  createBullBoard({
    queues: [new BullMQAdapter(options.queue, { readOnlyMode: options.readOnly === true })],
    serverAdapter,
  });
  await fastify.register(serverAdapter.registerPlugin());
}
