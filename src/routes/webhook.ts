import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createMarkApiKey, requireApiKey } from '../auth/api-key.js';
import { webhookRateLimitHook } from '../plugins/rate-limit.js';
import { enqueueTivePayload } from '../queue/enqueue.js';
import { enqueueQuarantine, type QuarantineQueue } from '../queue/quarantine-queue.js';
import type { TiveQueue } from '../queue/tive-queue.js';
import { INGEST_LATENCY_KEY, type PipelineStats } from '../lib/pipeline-stats.js';
import type { TivePayload } from '../transform/types.js';
import { checkTive, tiveDocSchema } from '../validation/tive.js';
import { errorSchemas, SECURITY } from './openapi.js';

export interface WebhookOptions {
  apiKey: string;
  queue: TiveQueue;
  quarantineQueue: QuarantineQueue;
  enqueueTimeoutMs: number;
  stats?: PipelineStats;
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
        createMarkApiKey(options.apiKey),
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
      validatorCompiler: () => checkTive,
    },
    async (request, reply) => {
      if (request.validationError) {
        const reason = request.validationError.message;
        const quarantined = await enqueueQuarantine(
          options.quarantineQueue,
          { stage: 'validation', reason, body: request.body },
          options.enqueueTimeoutMs,
          request.log,
        );
        request.log.info({ reason, quarantined }, 'tive payload rejected');
        options.stats?.increment('rejected');
        return reply.status(400).send({ error: 'validation_failed', message: reason, quarantined });
      }
      const { jobId, redelivered } = await enqueueTivePayload(options.queue, request.body, options.enqueueTimeoutMs);
      request.log.info({ job_id: jobId, redelivered }, 'tive payload accepted');
      options.stats?.increment('received');
      // The worker only counts duplicates it processes; a byte-identical redelivery reuses the job and never reaches it.
      if (redelivered) options.stats?.increment('duplicate');
      // From the moment the request arrived, so auth, the rate limit, parsing and validation are included.
      options.stats?.recordLatency(INGEST_LATENCY_KEY, reply.elapsedTime);
      return reply.status(202).send({ status: 'accepted', job_id: jobId });
    },
  );
}
