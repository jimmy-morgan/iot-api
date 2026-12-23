import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Logger } from 'pino';
import { withTimeout } from '../lib/timeout.js';

export interface DependencyClients {
  pool: Pick<pg.Pool, 'query'>;
  connection: Pick<Redis, 'status' | 'ping'>;
}

/** True when PostgreSQL and Valkey both answer in time. Never pings a connection that isn't ready, so pings can't pile up in its offline queue. */
export async function checkDependencies({ pool, connection }: DependencyClients, timeoutMs: number): Promise<boolean> {
  if (connection.status !== 'ready') return false;
  try {
    await Promise.all([withTimeout(pool.query('SELECT 1'), timeoutMs), withTimeout(connection.ping(), timeoutMs)]);
    return true;
  } catch {
    return false;
  }
}

export interface PausableWorker {
  isPaused(): boolean;
  pause(doNotWaitActive?: boolean): Promise<void>;
  resume(): void | Promise<void>;
}

export interface WatchdogOptions {
  worker: PausableWorker;
  checks: () => Promise<boolean>;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  intervalMs?: number;
}

/** Pauses the worker while a dependency is down, so an outage buffers jobs instead of spending their retries. */
export function startWatchdog({ worker, checks, logger, intervalMs = 5000 }: WatchdogOptions) {
  let stopped = false;
  let inFlight: Promise<void> | undefined;

  const tick = async () => {
    const healthy = await checks().catch(() => false);
    if (stopped) return;
    try {
      if (!healthy && !worker.isPaused()) {
        await worker.pause(true);
        logger.warn('dependency unavailable, worker paused');
      } else if (healthy && worker.isPaused()) {
        await worker.resume();
        logger.info('dependencies recovered, worker resumed');
      }
    } catch (err) {
      logger.error({ err }, 'watchdog failed to toggle worker');
    }
  };

  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = tick().finally(() => {
      inFlight = undefined;
    });
  }, intervalMs);

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
