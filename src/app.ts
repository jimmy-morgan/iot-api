import { randomUUID } from 'node:crypto';
import fastifyHelmet from '@fastify/helmet';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { ApiConfig } from './config/env.js';
import { createDb, type Db } from './db/client.js';
import { errorHandler } from './lib/errors.js';
import { loggerOptions } from './lib/logger.js';
import { closeValkeyClient, createValkeyClient } from './lib/valkey.js';
import { registerDocs } from './plugins/docs.js';
import { QUEUE_UI_PATH, queueUi } from './plugins/queue-ui.js';
import { registerRateLimit } from './plugins/rate-limit.js';
import { createQuarantineQueue, QUARANTINE_QUEUE, type QuarantineQueue } from './queue/quarantine-queue.js';
import { createQueue, jobOptions, TIVE_QUEUE, type TiveQueue } from './queue/tive-queue.js';
import { healthRoutes } from './routes/health.js';
import { inspectRoutes } from './routes/inspect.js';
import { pipelineRoutes } from './routes/pipeline.js';
import { createPipelineStats } from './lib/pipeline-stats.js';
import { webhookRoutes } from './routes/webhook.js';

export const BODY_LIMIT_BYTES = 1_048_576;

/** Overrides for tests: injected clients, or a unique queue name and rate-limit namespace. */
export interface AppDeps {
  rateLimitClient?: Redis;
  queueConnection?: Redis;
  readinessClient?: Redis;
  /** Key prefix for the pipeline counters; tests give each app its own. */
  statsPrefix?: string;
  queue?: TiveQueue;
  quarantineQueue?: QuarantineQueue;
  db?: Db;
  queueName?: string;
  quarantineQueueName?: string;
  rateLimitNameSpace?: string;
}

export interface AppClients {
  rateLimitClient: Redis;
  queueConnection: Redis;
  readinessClient: Redis;
  queue: TiveQueue;
  quarantineQueue: QuarantineQueue;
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
  const quarantineQueue =
    deps.quarantineQueue ??
    createQuarantineQueue(
      queueConnection,
      app.log,
      jobOptions(config),
      deps.quarantineQueueName ?? QUARANTINE_QUEUE,
    );
  // Only a pool created here is ended here; an injected Db belongs to the caller.
  const created = deps.db ? undefined : createDb(config, app.log);
  const db = deps.db ?? created!.db;
  app.decorate('clients', { rateLimitClient, queueConnection, readinessClient, queue, quarantineQueue, db });

  app.addHook('onClose', async () => {
    await Promise.all([queue.close(), quarantineQueue.close()]);
    await Promise.all([rateLimitClient, queueConnection, readinessClient].map(closeValkeyClient));
    await created?.pool.end();
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  app.setErrorHandler(errorHandler);
  // TEMPORARY: proxy header diagnostic, removed once TRUST_PROXY is set.
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-proxy-diagnostic'] !== '1') return;
    const h = request.headers;
    request.log.info(
      {
        proxy_diagnostic: {
          ip: request.ip,
          socket: request.socket.remoteAddress,
          xff: h['x-forwarded-for'],
          cf_connecting_ip: h['cf-connecting-ip'],
          true_client_ip: h['true-client-ip'],
          x_real_ip: h['x-real-ip'],
        },
      },
      'proxy diagnostic',
    );
  });
  app.decorateRequest('authenticated', false);
  app.decorateRequest('apiKeyDigest', null);

  await app.register(fastifyHelmet);
  if (config.DOCS_ENABLED) await registerDocs(app);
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
      readOnly: config.QUEUE_UI_READ_ONLY,
      queue,
    });
  }
  await app.register(healthRoutes, { readinessClient, timeoutMs: config.VALKEY_COMMAND_TIMEOUT_MS });
  const stats = createPipelineStats(queueConnection, deps.statsPrefix);
  await app.register(webhookRoutes, {
    stats,
    apiKey: config.TIVE_API_KEY,
    queue,
    quarantineQueue,
    enqueueTimeoutMs: config.VALKEY_COMMAND_TIMEOUT_MS,
  });
  await app.register(inspectRoutes, {
    apiKey: config.TIVE_API_KEY,
    queue,
    db,
    valkeyTimeoutMs: config.VALKEY_COMMAND_TIMEOUT_MS,
  });
  await app.register(pipelineRoutes, {
    apiKey: config.TIVE_API_KEY,
    queue,
    db,
    statsClient: readinessClient,
    statsPrefix: deps.statsPrefix,
    timeoutMs: config.VALKEY_COMMAND_TIMEOUT_MS,
  });

  return app;
}
