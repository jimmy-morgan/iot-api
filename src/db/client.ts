import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Logger } from 'pino';
import type { PostgresConfig } from '../config/env.js';

export type Db = NodePgDatabase;
export type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
/** A pool-backed database or an open transaction. */
export type Executor = Db | Transaction;

const CONNECTION_TIMEOUT_MS = 5000;

export function createDb(config: PostgresConfig & { DATABASE_POOL_MAX: number }, logger: Pick<Logger, 'warn'>) {
  const pool = new pg.Pool({
    host: config.POSTGRES_HOST,
    port: config.POSTGRES_PORT,
    user: config.POSTGRES_USER,
    password: config.POSTGRES_PASSWORD,
    database: config.POSTGRES_DB,
    max: config.DATABASE_POOL_MAX,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    ssl: config.POSTGRES_SSL ? true : undefined,
  });
  pool.on('error', (err) => logger.warn({ err: { message: err.message } }, 'postgres idle client error'));
  return { db: drizzle({ client: pool }), pool };
}
