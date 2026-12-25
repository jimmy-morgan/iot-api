import { pino } from 'pino';
import { ConfigError, loadWorkerConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { loggerOptions } from './lib/logger.js';
import { onShutdown } from './lib/shutdown.js';
import { withTimeout } from './lib/timeout.js';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from './lib/valkey.js';
import { startWorkers } from './worker/run.js';
import { createDependencyCheck } from './worker/watchdog.js';

const STARTUP_CHECK_TIMEOUT_MS = 5000;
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

await waitUntilReady(connection, STARTUP_CHECK_TIMEOUT_MS);
if (!(await createDependencyCheck({ pool, connection })(STARTUP_CHECK_TIMEOUT_MS))) {
  logger.error('startup check failed: PostgreSQL or Valkey unreachable');
  await withTimeout(pool.end(), STARTUP_CLEANUP_TIMEOUT_MS).catch(() => {});
  await closeValkeyClient(connection);
  process.exit(1);
}

const workers = startWorkers({ db, pool, connection, logger, concurrency: config.WORKER_CONCURRENCY });

onShutdown(logger, async () => {
  await workers.stop();
  await pool.end();
  await closeValkeyClient(connection);
});
