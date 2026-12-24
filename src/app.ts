import { randomUUID } from 'node:crypto';
import fastifyHelmet from '@fastify/helmet';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { ApiConfig } from './config/env.js';
import { createDb, type Db } from './db/client.js';
import { errorHandler } from './lib/errors.js';
import { loggerOptions } from './lib/logger.js';
import { closeValkeyClient, createValkeyClient } from './lib/valkey.js';
import { QUEUE_UI_PATH, queueUi } from './plugins/queue-ui.js';
import { registerRateLimit } from './plugins/rate-limit.js';
import { createQueue, jobOptions, TIVE_QUEUE, type TiveQueue } from './queue/tive-queue.js';
import { healthRoutes } from './routes/health.js';
import { inspectRoutes } from './routes/inspect.js';
import { webhookRoutes } from './routes/webhook.js';

export const BODY_LIMIT_BYTES = 1_048_576;

/** Overrides for tests: injected clients, or a unique queue name and rate-limit namespace. */
export interface AppDeps {
  rateLimitClient?: Redis;
  queueConnection?: Redis;
  readinessClient?: Redis;
  queue?: TiveQueue;
  db?: Db;
  queueName?: string;
  rateLimitNameSpace?: string;
}

export interface AppClients {
  rateLimitClient: Redis;
  queueConnection: Redis;
  readinessClient: Redis;
  queue: TiveQueue;
  db: Db;
}

declare module 'fastify' {
  interface FastifyInstance {
    clients: AppClients;
  }
}

// A hop count trusts that many proxies, as proxy-addr does for numbers.
function trustProxyOption(value: ApiConfig['TRUST_PROXY']) {
  return typeof value === 'number' ? (_address: string, hop: number) => hop < value : value;
}

export async function buildApp(config: ApiConfig, deps: AppDeps = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: loggerOptions(config.LOG_LEVEL),
    genReqId: () => randomUUID(),
    bodyLimit: BODY_LIMIT_BYTES,
    trustProxy: trustProxyOption(config.TRUST_PROXY),
  });

  const rateLimitClient = deps.rateLimitClient ?? createValkeyClient(config, 'rateLimit', app.log);
  const queueConnection = deps.queueConnection ?? createValkeyClient(config, 'queue', app.log);
  const readinessClient = deps.readinessClient ?? createValkeyClient(config, 'queue', app.log);
  const queue =
    deps.queue ?? createQueue(queueConnection, app.log, jobOptions(config), deps.queueName ?? TIVE_QUEUE);
  // Only a pool created here is ended here; an injected Db belongs to the caller.
  const created = deps.db ? undefined : createDb(config, app.log);
  const db = deps.db ?? created!.db;
  app.decorate('clients', { rateLimitClient, queueConnection, readinessClient, queue, db });

  app.addHook('onClose', async () => {
    await queue.close();
    await Promise.all([rateLimitClient, queueConnection, readinessClient].map(closeValkeyClient));
    await created?.pool.end();
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  app.setErrorHandler(errorHandler);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('apiKeyDigest', null);

  await app.register(fastifyHelmet);
  await registerRateLimit(app, {
    redis: rateLimitClient,
    nameSpace: deps.rateLimitNameSpace ?? 'iot-api-rl:',
    max: config.RATE_LIMIT_MAX,
    timeWindow: config.RATE_LIMIT_WINDOW_MS,
  });

  if (config.QUEUE_UI_ENABLED && config.QUEUE_UI_USER && config.QUEUE_UI_PASSWORD) {
    await app.register(queueUi, {
      prefix: QUEUE_UI_PATH,
      user: config.QUEUE_UI_USER,
      password: config.QUEUE_UI_PASSWORD,
      queue,
    });
  }
  await app.register(healthRoutes, { readinessClient, timeoutMs: config.VALKEY_COMMAND_TIMEOUT_MS });
  await app.register(webhookRoutes, {
    apiKey: config.TIVE_API_KEY,
    queue,
    enqueueTimeoutMs: config.VALKEY_COMMAND_TIMEOUT_MS,
  });
  await app.register(inspectRoutes, {
    apiKey: config.TIVE_API_KEY,
    queue,
    db,
    valkeyTimeoutMs: config.VALKEY_COMMAND_TIMEOUT_MS,
  });

  return app;
}
