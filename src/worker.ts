import { Worker } from 'bullmq';
import { pino } from 'pino';
import { ConfigError, loadWorkerConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { loggerOptions } from './lib/logger.js';
import { onShutdown } from './lib/shutdown.js';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from './lib/valkey.js';
import { TIVE_QUEUE } from './queue/tive-queue.js';
import { createProcessor } from './worker/processor.js';
import { checkDependencies, startWatchdog } from './worker/watchdog.js';

const STARTUP_CHECK_TIMEOUT_MS = 5000;
const WATCHDOG_CHECK_TIMEOUT_MS = 2000;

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

await waitUntilReady(connection, STARTUP_CHECK_TIMEOUT_MS);
if (!(await checkDependencies({ pool, connection }, STARTUP_CHECK_TIMEOUT_MS))) {
  logger.error('startup check failed: PostgreSQL or Valkey unreachable');
  await pool.end().catch(() => {});
  await closeValkeyClient(connection);
  process.exit(1);
}

const worker = new Worker(TIVE_QUEUE, createProcessor({ db, logger }), {
  connection,
  concurrency: config.WORKER_CONCURRENCY,
});
worker.on('failed', (job, err) =>
  logger.warn(
    { job_id: job?.id, device_imei: job?.data.DeviceId, timestamp: job?.data.EntryTimeEpoch, err: { message: err.message } },
    'job failed',
  ),
);
worker.on('error', (err) => logger.error({ err: { message: err.message } }, 'worker error'));

const watchdog = startWatchdog({
  worker,
  logger,
  checks: () => checkDependencies({ pool, connection }, WATCHDOG_CHECK_TIMEOUT_MS),
});
logger.info({ queue: TIVE_QUEUE, concurrency: config.WORKER_CONCURRENCY }, 'worker started');

onShutdown(logger, async () => {
  await watchdog.stop();
  await worker.close();
  await pool.end();
  await closeValkeyClient(connection);
});
