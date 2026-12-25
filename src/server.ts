import { existsSync } from 'node:fs';
import { buildApp } from './app.js';
import { ConfigError, loadApiConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { onShutdown } from './lib/shutdown.js';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from './lib/valkey.js';
import { startWorkers } from './worker/run.js';

// Covers a bare `node dist/server.js` too; variables already set in the environment win.
if (existsSync('.env')) process.loadEnvFile('.env');

try {
  const config = loadApiConfig();
  if (config.MIGRATE_ON_START) await runMigrations(config);
  const app = await buildApp(config);
  // Best effort: a down Valkey must not block startup; requests get 503 until it is back.
  const { rateLimitClient, queueConnection, readinessClient } = app.clients;
  await Promise.all(
    [rateLimitClient, queueConnection, readinessClient].map((client) =>
      waitUntilReady(client, config.VALKEY_CONNECT_TIMEOUT_MS),
    ),
  );

  // Single-service hosting: the worker shares this process but keeps its own pool and blocking connection.
  let stopWorkers = async () => {};
  if (config.WORKER_IN_PROCESS) {
    const { db, pool } = createDb(config, app.log);
    const connection = createValkeyClient(config, 'worker', app.log);
    const workers = startWorkers({ db, pool, connection, logger: app.log, concurrency: config.WORKER_CONCURRENCY! });
    stopWorkers = async () => {
      await workers.stop();
      await pool.end();
      await closeValkeyClient(connection);
    };
  }

  onShutdown(app.log, async () => {
    await stopWorkers();
    await app.close();
  });
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}
