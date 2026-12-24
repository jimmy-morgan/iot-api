import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Logger } from 'pino';
import { withTimeout } from '../lib/timeout.js';

export interface DependencyClients {
  pool: Pick<pg.Pool, 'connect'>;
  connection: Pick<Redis, 'status' | 'ping'>;
}

/**
 * Returns a check that is true when PostgreSQL and Valkey both answer in time. Never pings a connection that isn't
 * ready or still owes an earlier ping, so pings can't pile up behind a stalled Valkey.
 */
export function createDependencyCheck({ pool, connection }: DependencyClients): (timeoutMs: number) => Promise<boolean> {
  let pendingPing: Promise<unknown> | undefined;

  const ping = (timeoutMs: number) => {
    pendingPing = connection.ping().finally(() => {
      pendingPing = undefined;
    });
    return withTimeout(pendingPing, timeoutMs);
  };

  return async (timeoutMs) => {
    if (connection.status !== 'ready' || pendingPing) return false;
    try {
      await Promise.all([selectOne(pool, timeoutMs), ping(timeoutMs)]);
      return true;
    } catch {
      return false;
    }
  };
}

// A timed-out client is destroyed rather than returned, so a stalled query can't hold the pool (or pool.end()) open.
// pg-pool detaches its own error listener while a client is lent out and reattaches it on release, so the probe
// listens for a dropped connection itself until then; otherwise pg's client 'error' event crashes the worker.
async function selectOne(pool: DependencyClients['pool'], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const connecting = pool.connect();
  let client: pg.PoolClient;
  try {
    client = await withTimeout(connecting, timeoutMs);
  } catch (err) {
    connecting.then(
      (late) => late.release(true),
      () => {},
    );
    throw err;
  }
  let onError!: (err: Error) => void;
  const dropped = new Promise<never>((_, reject) => (onError = reject));
  client.on('error', onError);
  try {
    await withTimeout(Promise.race([client.query('SELECT 1'), dropped]), Math.max(deadline - Date.now(), 0));
    client.release();
  } catch (err) {
    client.release(true);
    throw err;
  } finally {
    client.off('error', onError);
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
