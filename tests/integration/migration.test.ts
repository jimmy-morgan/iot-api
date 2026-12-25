import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, describe, expect, it } from 'vitest';
import { loadMigrateConfig } from '../../src/config/env.js';
import { createDb } from '../../src/db/client.js';
import { devices, readings } from '../../src/db/schema.js';
import { testDbEnv } from './global-setup.js';

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));
const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 2 }, { warn: () => {} });

afterAll(async () => {
  await pool.end();
});

async function resetDatabase() {
  await db.execute(sql`DROP EXTENSION IF EXISTS postgis CASCADE`);
  await db.execute(sql`DROP SCHEMA public CASCADE`);
  await db.execute(sql`CREATE SCHEMA public`);
  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`);
}

const postgisInstalled = async () =>
  (await db.execute(sql`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`)).rows.length === 1;

async function tables() {
  const result = await db.execute<{ table_name: string }>(
    sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  return result.rows.map((row) => row.table_name).filter((name) => name !== 'spatial_ref_sys');
}

describe('migrations', () => {
  it('apply to an empty database where the postgis extension has not been created', async () => {
    await resetDatabase();
    expect(await postgisInstalled()).toBe(false);

    await migrate(db, { migrationsFolder });

    expect(await postgisInstalled()).toBe(true);
    expect(await tables()).toEqual(['devices', 'quarantined_payloads', 'reading_payloads', 'readings']);
  });

  it('generate the geography point from the coordinates', async () => {
    const [device] = await db
      .insert(devices)
      .values({ imei: '300000000000001', name: 'MIGRATE', provider: 'Tive', type: 'Active', firstSeenAt: 1, lastSeenAt: 1 })
      .returning({ id: devices.id });
    await db.insert(readings).values({ deviceId: device!.id, timestamp: 1, latitude: 40.810562, longitude: -73.879285 });

    const result = await db.execute<{ point: string }>(sql`SELECT ST_AsText(location) AS point FROM readings`);
    expect(result.rows).toEqual([{ point: 'POINT(-73.879285 40.810562)' }]);
  });

  it('are a no-op when applied again', async () => {
    await expect(migrate(db, { migrationsFolder })).resolves.toBeUndefined();
    expect(await db.select({ id: readings.id }).from(readings)).toHaveLength(1);
  });
});
