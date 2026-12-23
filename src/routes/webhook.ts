import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createMarkApiKey, requireApiKey } from '../auth/api-key.js';
import { webhookRateLimitHook } from '../plugins/rate-limit.js';
import { enqueueTivePayload } from '../queue/enqueue.js';
import type { TiveQueue } from '../queue/tive-queue.js';
import type { TivePayload } from '../transform/types.js';
import { tiveBodySchema, validateTive } from '../validation/tive.js';

export interface WebhookOptions {
  apiKey: string;
  queue: TiveQueue;
  enqueueTimeoutMs: number;
}

// Fastify's built-in text/plain parser would otherwise turn a non-JSON body into a 400 instead of a 415.
export async function requireJsonContentType(request: FastifyRequest, reply: FastifyReply) {
  const header = request.headers['content-type'];
  const mediaType = typeof header === 'string' ? (header.split(';')[0] ?? '').trim().toLowerCase() : '';
  if (mediaType !== 'application/json') return reply.status(415).send({ error: 'unsupported_media_type' });
}

export async function webhookRoutes(fastify: FastifyInstance, options: WebhookOptions): Promise<void> {
  fastify.decorateRequest('authenticated', false);
  fastify.decorateRequest('apiKeyDigest', null);

  fastify.post<{ Body: TivePayload }>(
    '/api/webhook/tive',
    {
      // Every check runs before the body is parsed, so an unauthenticated malformed body gets 401, not 400.
      onRequest: [
        createMarkApiKey(options.apiKey),
        webhookRateLimitHook(fastify),
        requireApiKey,
        requireJsonContentType,
      ],
      schema: {
        body: tiveBodySchema,
        response: {
          202: {
            type: 'object',
            required: ['status', 'job_id'],
            properties: { status: { type: 'string', const: 'accepted' }, job_id: { type: 'string' } },
          },
        },
      },
      validatorCompiler: () => validateTive,
    },
    async (request, reply) => {
      const jobId = await enqueueTivePayload(options.queue, request.body, options.enqueueTimeoutMs);
      return reply.status(202).send({ status: 'accepted', job_id: jobId });
    },
  );
}
