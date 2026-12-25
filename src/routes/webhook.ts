import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createMarkApiKey, requireApiKey, type ApiKey } from '../auth/api-key.js';
import { webhookRateLimitHook } from '../plugins/rate-limit.js';
import { enqueueTivePayload } from '../queue/enqueue.js';
import { enqueueQuarantine, type QuarantineQueue } from '../queue/quarantine-queue.js';
import type { TiveQueue } from '../queue/tive-queue.js';
import type { TivePayload } from '../transform/types.js';
import { tiveDocSchema, validateTive } from '../validation/tive.js';
import { errorSchemas, SECURITY } from './openapi.js';

export interface WebhookOptions {
  apiKeys: readonly ApiKey[];
  queue: TiveQueue;
  quarantineQueue: QuarantineQueue;
  enqueueTimeoutMs: number;
}

// Fastify's built-in text/plain parser would otherwise turn a non-JSON body into a 400 instead of a 415.
export async function requireJsonContentType(request: FastifyRequest, reply: FastifyReply) {
  const header = request.headers['content-type'];
  const mediaType = typeof header === 'string' ? (header.split(';')[0] ?? '').trim().toLowerCase() : '';
  if (mediaType !== 'application/json') return reply.status(415).send({ error: 'unsupported_media_type' });
}

export async function webhookRoutes(fastify: FastifyInstance, options: WebhookOptions): Promise<void> {
  fastify.post<{ Body: TivePayload }>(
    '/api/webhook/tive',
    {
      // Every check runs before the body is parsed, so an unauthenticated malformed body gets 401, not 400.
      onRequest: [
        createMarkApiKey(options.apiKeys),
        webhookRateLimitHook(fastify),
        requireApiKey,
        requireJsonContentType,
      ],
      attachValidation: true,
      schema: {
        summary: 'Receive one Tive reading',
        description:
          'Validates, queues and answers 202; the worker transforms it to PAXAFE and stores it. A schema ' +
          'violation answers 400 and keeps the body in the quarantine for review and replay.',
        tags: ['webhook'],
        security: SECURITY,
        body: tiveDocSchema,
        response: {
          202: {
            type: 'object',
            required: ['status', 'job_id'],
            properties: { status: { type: 'string', const: 'accepted' }, job_id: { type: 'string' } },
          },
          400: {
            type: 'object',
            required: ['error', 'message'],
            properties: {
              error: { type: 'string', example: 'validation_failed' },
              message: { type: 'string' },
              quarantined: { type: 'boolean' },
            },
          },
          ...errorSchemas(401, 413, 415, 429, 503),
        },
      },
      validatorCompiler: () => validateTive,
    },
    async (request, reply) => {
      const log = request.log.child({ api_key: request.apiKeyLabel });
      if (request.validationError) {
        const reason = request.validationError.message;
        const quarantined = await enqueueQuarantine(
          options.quarantineQueue,
          { stage: 'validation', reason, body: request.body },
          options.enqueueTimeoutMs,
          log,
        );
        log.info({ reason, quarantined }, 'tive payload rejected');
        return reply.status(400).send({ error: 'validation_failed', message: reason, quarantined });
      }
      const jobId = await enqueueTivePayload(options.queue, request.body, options.enqueueTimeoutMs);
      log.info({ job_id: jobId }, 'tive payload accepted');
      return reply.status(202).send({ status: 'accepted', job_id: jobId });
    },
  );
}
