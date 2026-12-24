import { Redis, type RedisOptions } from 'ioredis';
import type { Logger } from 'pino';
import type { ValkeyConfig } from '../config/env.js';
import { isValkeyUnavailable, ServiceUnavailableError } from './errors.js';
import { TimeoutError, withTimeout } from './timeout.js';

export type ValkeyRole = 'rateLimit' | 'queue' | 'worker';

const QUIT_TIMEOUT_MS = 2000;

export function createValkeyClient(config: ValkeyConfig, role: ValkeyRole, logger: Pick<Logger, 'warn'>): Redis {
  const common: RedisOptions = {
    password: config.VALKEY_PASSWORD,
    connectTimeout: config.VALKEY_CONNECT_TIMEOUT_MS,
    connectionName: `iot-api-${role}`,
  };
  const options: RedisOptions =
    role === 'worker'
      ? { ...common, maxRetriesPerRequest: null }
      : {
          ...common,
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
          commandTimeout: config.VALKEY_COMMAND_TIMEOUT_MS,
        };
  const client = new Redis(config.VALKEY_URL, options);
  client.on('error', (err: Error) => logger.warn({ role, err: { message: err.message } }, 'valkey client error'));
  return client;
}

// ioredis does not replay 'ready' for listeners attached after the fact, hence the status check first.
export function waitUntilReady(client: Redis, timeoutMs: number): Promise<void> {
  if (client.status === 'ready') return Promise.resolve();
  return new Promise((resolve) => {
    const onReady = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.off('ready', onReady);
      resolve();
    }, timeoutMs);
    client.once('ready', onReady);
  });
}

/** Bounds a Valkey call and turns a timeout or outage into a 503. */
export async function withValkeyTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  try {
    return await withTimeout(promise, timeoutMs);
  } catch (err) {
    if (err instanceof TimeoutError || isValkeyUnavailable(err)) throw new ServiceUnavailableError({ cause: err });
    throw err;
  }
}

export async function closeValkeyClient(client: Redis): Promise<void> {
  if (client.status !== 'ready') {
    client.disconnect();
    return;
  }
  try {
    await withTimeout(client.quit(), QUIT_TIMEOUT_MS);
  } catch {
    client.disconnect();
  }
}
