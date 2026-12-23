import { loadMigrateConfig } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';

type Env = Record<string, string | undefined>;

/** Refuses a test database that could be the application's own: migrations and TRUNCATE run against it. */
export function assertTestDatabase(env: Env): string {
  const testDb = env.POSTGRES_TEST_DB?.trim();
  if (!testDb || testDb === env.POSTGRES_DB?.trim()) {
    throw new Error('POSTGRES_TEST_DB must be set and differ from POSTGRES_DB before running integration tests');
  }
  return testDb;
}

export function testDbEnv(env: Env = process.env): Env {
  return { ...env, POSTGRES_DB: assertTestDatabase(env) };
}

export default async function setup() {
  await runMigrations(loadMigrateConfig(testDbEnv()));
}
