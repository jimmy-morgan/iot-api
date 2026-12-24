import { Worker } from 'bullmq';
import { pino } from 'pino';
import { ConfigError, loadWorkerConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { loggerOptions } from './lib/logger.js';
import { onShutdown } from './lib/shutdown.js';
import { withTimeout } from './lib/timeout.js';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from './lib/valkey.js';
import { TIVE_QUEUE } from './queue/tive-queue.js';
import { createProcessor, logJobFailure } from './worker/processor.js';
import { createDependencyCheck, startWatchdog } from './worker/watchdog.js';

const STARTUP_CHECK_TIMEOUT_MS = 5000;
const WATCHDOG_CHECK_TIMEOUT_MS = 2000;
const STARTUP_CLEANUP_TIMEOUT_MS = 2000;

let config: ReturnType<typeof loadWorkerConfig>;
try {
  config = loadWorkerConfig();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}

const logger = pino(loggerOptions(config.LOG_LEVEL));
const { db, pool } = createDb(config, logger);
const connection = createValkeyClient(config, 'worker', logger);

const checkDependencies = createDependencyCheck({ pool, connection });

await waitUntilReady(connection, STARTUP_CHECK_TIMEOUT_MS);
if (!(await checkDependencies(STARTUP_CHECK_TIMEOUT_MS))) {
  logger.error('startup check failed: PostgreSQL or Valkey unreachable');
  await withTimeout(pool.end(), STARTUP_CLEANUP_TIMEOUT_MS).catch(() => {});
  await closeValkeyClient(connection);
  process.exit(1);
}

const worker = new Worker(TIVE_QUEUE, createProcessor({ db, logger }), {
  connection,
  concurrency: config.WORKER_CONCURRENCY,
});
worker.on('failed', logJobFailure(logger));
worker.on('error', (err) => logger.error({ err: { message: err.message } }, 'worker error'));

const watchdog = startWatchdog({
  worker,
  logger,
  checks: () => checkDependencies(WATCHDOG_CHECK_TIMEOUT_MS),
});
logger.info({ queue: TIVE_QUEUE, concurrency: config.WORKER_CONCURRENCY }, 'worker started');

onShutdown(logger, async () => {
  await watchdog.stop();
  await worker.close();
  await pool.end();
  await closeValkeyClient(connection);
});
