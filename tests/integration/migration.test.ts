import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, describe, expect, it } from 'vitest';
import { loadMigrateConfig } from '../../src/config/env.js';
import { createDb } from '../../src/db/client.js';
import { devices, providerIdFor, readings } from '../../src/db/schema.js';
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
    expect(await tables()).toEqual(['devices', 'providers', 'quarantined_payloads', 'reading_payloads', 'readings']);
  });

  it('generate the geography point from the coordinates', async () => {
    const [device] = await db
      .insert(devices)
      .values({ imei: '300000000000001', name: 'MIGRATE', providerId: providerIdFor('Tive'), type: 'Active', firstSeenAt: 1, lastSeenAt: 1 })
      .returning({ id: devices.id });
    await db.insert(readings).values({ deviceId: device!.id, timestamp: 1, latitude: 40.810562, longitude: -73.879285 });

    const result = await db.execute<{ point: string }>(sql`SELECT ST_AsText(location) AS point FROM readings`);
    expect(result.rows).toEqual([{ point: 'POINT(-73.879285 40.810562)' }]);
  });

  it('are a no-op when applied again', async () => {
    await expect(migrate(db, { migrationsFolder })).resolves.toBeUndefined();
    expect(await db.select({ id: readings.id }).from(readings)).toHaveLength(1);
  });

  it('0003 moves existing devices from the provider text column to the providers lookup table', async () => {
    // The migrations up to 0002 only, so a device can be written the way it was stored before 0003.
    const before = mkdtempSync(join(tmpdir(), 'migrations-0002-'));
    try {
      cpSync(migrationsFolder, before, { recursive: true, filter: (path) => !/0003_[^/]*\.sql$/.test(path) });
      const journalPath = join(before, 'meta', '_journal.json');
      const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] };
      journal.entries = journal.entries.filter((entry) => entry.idx <= 2);
      writeFileSync(journalPath, JSON.stringify(journal));

      await resetDatabase();
      await migrate(db, { migrationsFolder: before });
      await db.execute(sql`
        INSERT INTO devices (imei, name, provider, type, first_seen_at, last_seen_at)
        VALUES ('300000000000002', 'LEGACY', 'Tive', 'Active', 1, 1)`);
    } finally {
      rmSync(before, { recursive: true, force: true });
    }

    await migrate(db, { migrationsFolder });

    const result = await db.execute<{ code: string }>(sql`
      SELECT p.code FROM devices d JOIN providers p ON p.id = d.provider_id WHERE d.imei = '300000000000002'`);
    expect(result.rows).toEqual([{ code: 'Tive' }]);
    const codes = await db.execute<{ code: string }>(sql`SELECT code FROM providers ORDER BY id`);
    expect(codes.rows.map((row) => row.code)).toEqual(['Paxafe', 'Tive', 'TagnTrac', 'Others', 'Elpro', 'kn', 'peli', 'tempmate']);
    const column = await db.execute(
      sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'devices' AND column_name = 'provider'`,
    );
    expect(column.rows).toHaveLength(0);
  });
});
