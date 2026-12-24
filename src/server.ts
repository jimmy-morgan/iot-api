import { existsSync } from 'node:fs';
import { buildApp } from './app.js';
import { ConfigError, loadApiConfig } from './config/env.js';
import { onShutdown } from './lib/shutdown.js';
import { waitUntilReady } from './lib/valkey.js';

// Covers a bare `node dist/server.js` too; variables already set in the environment win.
if (existsSync('.env')) process.loadEnvFile('.env');

try {
  const config = loadApiConfig();
  const app = await buildApp(config);
  // Best effort: a down Valkey must not block startup; requests get 503 until it is back.
  const { rateLimitClient, queueConnection, readinessClient } = app.clients;
  await Promise.all(
    [rateLimitClient, queueConnection, readinessClient].map((client) =>
      waitUntilReady(client, config.VALKEY_CONNECT_TIMEOUT_MS),
    ),
  );
  onShutdown(app.log, () => app.close());
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}
