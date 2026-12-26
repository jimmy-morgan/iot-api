import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppDeps } from '../../src/app.js';
import { loadApiConfig } from '../../src/config/env.js';
import type { Db } from '../../src/db/client.js';
import { providers } from '../../src/db/schema.js';
import { waitUntilReady } from '../../src/lib/valkey.js';
import { testDbEnv } from './global-setup.js';

export const API_KEY = 'integration-test-key';
/** Inspection and replay refuse the Tive key, so tests read with this one. */
export const QUEUE_UI_USER = 'admin';
export const QUEUE_UI_PASSWORD = 'integration-test-password';

export function testApiConfig(overrides: Record<string, string> = {}) {
  return loadApiConfig({
    ...testDbEnv(),
    HOST: '127.0.0.1',
    PORT: '3000',
    LOG_LEVEL: 'silent',
    TIVE_API_KEY: API_KEY,
    VALKEY_CONNECT_TIMEOUT_MS: '2000',
    VALKEY_COMMAND_TIMEOUT_MS: '1000',
    RATE_LIMIT_MAX: '1000',
    RATE_LIMIT_WINDOW_MS: '60000',
    JOB_ATTEMPTS: '6',
    JOB_BACKOFF_MS: '1000',
    QUEUE_UI_ENABLED: 'false',
    QUEUE_UI_USER,
    QUEUE_UI_PASSWORD,
    ...overrides,
  });
}

export interface TestApp {
  app: FastifyInstance;
  queueName: string;
  quarantineQueueName: string;
  nameSpace: string;
  statsPrefix: string;
  /** Removes the queue and rate-limit keys this app created, then closes it. */
  cleanup(): Promise<void>;
}

/** Builds the app on a unique queue and rate-limit namespace, so it never touches the compose stack's data. */
export async function buildTestApp(
  overrides: Record<string, string> = {},
  deps: AppDeps = {},
  { waitForValkey = true } = {},
): Promise<TestApp> {
  const config = testApiConfig(overrides);
  const id = randomUUID();
  const queueName = `tive-test-${id}`;
  const quarantineQueueName = `tive-quarantine-test-${id}`;
  const nameSpace = `iot-api-rl-test-${id}:`;
  const statsPrefix = `pipeline-test-${id}`;
  const app = await buildApp(config, { queueName, quarantineQueueName, rateLimitNameSpace: nameSpace, statsPrefix, ...deps });
  await app.ready();
  if (waitForValkey) {
    const { rateLimitClient, queueConnection, readinessClient } = app.clients;
    await Promise.all([rateLimitClient, queueConnection, readinessClient].map((client) => waitUntilReady(client, 5000)));
  }

  return {
    app,
    queueName,
    quarantineQueueName,
    nameSpace,
    statsPrefix,
    async cleanup() {
      if (waitForValkey) {
        const { rateLimitClient, queue, quarantineQueue } = app.clients;
        for (const created of [queue, quarantineQueue]) {
          if (typeof created.obliterate === 'function') await created.obliterate({ force: true });
        }
        const keys = [
          ...(await rateLimitClient.keys(`${nameSpace}*`)),
          ...(await rateLimitClient.keys(`${statsPrefix}:*`)),
          ...(await rateLimitClient.keys(`${queueName}:recovered:*`)),
        ];
        if (keys.length > 0) await rateLimitClient.del(...keys);
      }
      await app.close();
    },
  };
}

export function jsonHeaders(extra: Record<string, string> = {}) {
  return { 'content-type': 'application/json', 'x-api-key': API_KEY, ...extra };
}

/** The id migration 0003 gave a provider code, to compare with `devices.provider_id`. */
export async function providerIdOf(db: Db, code: string): Promise<number> {
  const [row] = await db.select({ id: providers.id }).from(providers).where(eq(providers.code, code));
  if (!row) throw new Error(`no provider ${code}`);
  return row.id;
}
