import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { pino } from 'pino';
import { ConfigError, loadMigrateConfig, type MigrateConfig } from '../config/env.js';
import { loggerOptions } from '../lib/logger.js';
import { createDb } from './client.js';

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

export async function runMigrations(config: MigrateConfig): Promise<void> {
  const logger = pino(loggerOptions(config.LOG_LEVEL));
  // A migration may rewrite a table, so it runs without the statement and lock limits.
  const { db, pool } = createDb({ ...config, DATABASE_POOL_MAX: 1 }, logger, { timeouts: false });
  try {
    await migrate(db, { migrationsFolder });
    logger.info({ database: config.POSTGRES_DB }, 'migrations applied');
  } finally {
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await runMigrations(loadMigrateConfig());
    process.exit(0);
  } catch (err) {
    console.error(err instanceof ConfigError ? err.message : err);
    process.exit(1);
  }
}
