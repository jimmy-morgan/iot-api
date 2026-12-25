import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, describe, expect, it } from 'vitest';
import { loadMigrateConfig } from '../../src/config/env.js';
import { createDb } from '../../src/db/client.js';
import { devices, readingPayloads, readings } from '../../src/db/schema.js';
import { validateLocation, validateSensor } from '../../src/validation/paxafe.js';
import { testDbEnv } from './global-setup.js';

const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));
const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 2 }, { warn: () => {} });

afterAll(async () => {
  await pool.end();
});

/** Empties the test database, PostGIS included, and applies only the first migration. */
async function resetToInitialSchema() {
  await db.execute(sql`DROP EXTENSION IF EXISTS postgis CASCADE`);
  await db.execute(sql`DROP SCHEMA public CASCADE`);
  await db.execute(sql`CREATE SCHEMA public`);
  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`);

  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  const folder = mkdtempSync(join(tmpdir(), 'iot-api-migrations-'));
  try {
    mkdirSync(join(folder, 'meta'));
    copyFileSync(join(migrationsFolder, '0000_init.sql'), join(folder, '0000_init.sql'));
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: [journal.entries[0]] }));
    await migrate(db, { migrationsFolder: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const migrateAll = () => migrate(db, { migrationsFolder });

async function tableExists(name: string) {
  const result = await db.execute<{ exists: boolean }>(sql`SELECT to_regclass(${`public.${name}`}) IS NOT NULL AS exists`);
  return result.rows[0]!.exists;
}

interface OldReading {
  imei: string;
  name: string;
  provider: string;
  type: string;
  timestamp: number;
  temperature: number | null;
  humidity: number | null;
  light: number | null;
  accelerometer: [number | null, number | null, number | null, number | null];
  latitude: number;
  longitude: number;
  accuracy: number | null;
  source: string | null;
  address: string | null;
  battery: number | null;
  dbm: number | null;
  wifi: number | null;
}

const IMEI_A = '100000000000001';
const IMEI_B = '100000000000002';
const T = 1_739_000_000_000;

const full: OldReading = {
  imei: IMEI_A,
  name: 'NEWEST',
  provider: 'Tive',
  type: 'Active',
  timestamp: T + 3000,
  temperature: 10.078125,
  humidity: 38.70000076293945,
  light: 125.5,
  accelerometer: [-0.5625, -0.4375, 0.6875, 0.9901862198596787],
  latitude: 40.810562,
  longitude: -73.879285,
  accuracy: 23,
  source: 'WiFi',
  address: '114 Hunts Point Market, Bronx, NY 10474, USA',
  battery: 65,
  dbm: -100,
  wifi: 5,
};

// Inserted in this order, so the newest timestamp has the lowest id.
const seeds: OldReading[] = [
  full,
  {
    ...full,
    name: 'OLDEST',
    provider: 'Paxafe',
    type: 'Passive',
    timestamp: T + 1000,
    temperature: null,
    humidity: null,
    light: null,
    accelerometer: [null, null, null, null],
    accuracy: null,
    source: null,
    address: null,
    battery: null,
    dbm: null,
    wifi: null,
  },
  {
    ...full,
    name: 'MIDDLE',
    timestamp: T + 2000,
    temperature: 0,
    humidity: 0,
    light: 0,
    accelerometer: [0, null, null, null],
    latitude: 0,
    longitude: 0,
    accuracy: 0,
    battery: 0,
    wifi: 0,
  },
  { ...full, imei: IMEI_B, name: 'FRACTIONS', timestamp: T + 5000, accuracy: 0.4, battery: 87.5, source: 'GPS' },
];

async function seedOldTables(): Promise<{ id: number; uuid: string; seed: OldReading }[]> {
  const inserted = [];
  for (const seed of seeds) {
    const [x, y, z, g] = seed.accelerometer;
    const result = await db.execute<{ id: string; uuid: string }>(sql`
      INSERT INTO paxafe_sensors (device_id, device_imei, timestamp, provider, type, temperature, humidity, light_level,
        accelerometer_x, accelerometer_y, accelerometer_z, accelerometer_magnitude)
      VALUES (${seed.name}, ${seed.imei}, ${seed.timestamp}, ${seed.provider}, ${seed.type}, ${seed.temperature},
        ${seed.humidity}, ${seed.light}, ${x}, ${y}, ${z}, ${g})
      RETURNING id, uuid`);
    const { id, uuid } = result.rows[0]!;
    await db.execute(sql`
      INSERT INTO paxafe_locations (sensor_id, device_id, device_imei, timestamp, provider, type, latitude, longitude,
        location_accuracy, location_source, full_address, battery_level, cellular_dbm, wifi_access_points)
      VALUES (${id}, ${seed.name}, ${seed.imei}, ${seed.timestamp}, ${seed.provider}, ${seed.type}, ${seed.latitude},
        ${seed.longitude}, ${seed.accuracy}, ${seed.source}, ${seed.address}, ${seed.battery}, ${seed.dbm}, ${seed.wifi})`);
    inserted.push({ id: Number(id), uuid, seed });
  }
  return inserted;
}

const roundOrNull = (value: number | null) => (value === null ? null : Math.round(value));

/** The documents the devices_readings migration rebuilds from the old columns, with 0002's integer rounding. */
function expectedPaxafe(seed: OldReading) {
  const [x, y, z, magnitude] = seed.accelerometer;
  const identity = {
    device_id: seed.name,
    device_imei: seed.imei,
    timestamp: seed.timestamp,
    provider: seed.provider,
    type: seed.type,
  };
  return {
    sensor: {
      ...identity,
      temperature: seed.temperature,
      humidity: seed.humidity,
      light_level: seed.light,
      accelerometer: seed.accelerometer.every((value) => value === null) ? null : { x, y, z, magnitude },
    },
    location: {
      ...identity,
      latitude: seed.latitude,
      longitude: seed.longitude,
      location_accuracy: roundOrNull(seed.accuracy),
      location_accuracy_category: null,
      location_source: seed.source,
      address: { full_address: seed.address },
      battery_level: roundOrNull(seed.battery),
      cellular_dbm: seed.dbm,
      wifi_access_points: seed.wifi,
    },
  };
}

describe('devices_readings migration', () => {
  it('applies to an empty database without the postgis extension', async () => {
    await resetToInitialSchema();
    const before = await db.execute(sql`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`);
    expect(before.rows).toHaveLength(0);

    await migrateAll();

    const after = await db.execute(sql`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`);
    expect(after.rows).toHaveLength(1);
    expect(await db.select().from(devices)).toEqual([]);
    expect(await db.select().from(readings)).toEqual([]);
    expect(await db.select().from(readingPayloads)).toEqual([]);
    expect(await tableExists('paxafe_sensors')).toBe(false);
    expect(await tableExists('paxafe_locations')).toBe(false);
  });

  it('moves every old reading to readings, linked to its device, with its PAXAFE JSON rebuilt', async () => {
    await resetToInitialSchema();
    const old = await seedOldTables();
    const oldCount = (await db.execute<{ count: string }>(sql`SELECT count(*) FROM paxafe_sensors`)).rows[0]!.count;

    await migrateAll();

    const storedDevices = await db.select().from(devices).orderBy(asc(devices.imei));
    const storedReadings = await db.select().from(readings).orderBy(asc(readings.id));
    const payloads = await db.select().from(readingPayloads);
    expect(storedReadings).toHaveLength(Number(oldCount));
    expect(payloads).toHaveLength(storedReadings.length);

    expect(storedDevices).toHaveLength(2);
    expect(storedDevices[0]).toMatchObject({
      imei: IMEI_A,
      name: 'NEWEST',
      provider: 'Tive',
      type: 'Active',
      firstSeenAt: T + 1000,
      lastSeenAt: T + 3000,
    });
    expect(storedDevices[1]).toMatchObject({ imei: IMEI_B, name: 'FRACTIONS', firstSeenAt: T + 5000, lastSeenAt: T + 5000 });
    const deviceIdOf = new Map(storedDevices.map((device) => [device.imei, device.id]));

    for (const { uuid, seed } of old) {
      const reading = storedReadings.find((row) => row.uuid === uuid);
      expect(reading, seed.name).toMatchObject({
        deviceId: deviceIdOf.get(seed.imei),
        timestamp: seed.timestamp,
        temperature: seed.temperature,
        humidity: seed.humidity,
        lightLevel: seed.light,
        accelerometerX: seed.accelerometer[0],
        accelerometerY: seed.accelerometer[1],
        accelerometerZ: seed.accelerometer[2],
        accelerometerMagnitude: seed.accelerometer[3],
        latitude: seed.latitude,
        longitude: seed.longitude,
        locationAccuracy: roundOrNull(seed.accuracy),
        locationAccuracyCategory: null,
        locationSource: seed.source,
        fullAddress: seed.address,
        batteryLevel: roundOrNull(seed.battery),
        cellularDbm: seed.dbm,
        wifiAccessPoints: seed.wifi,
      });

      const payload = payloads.find((row) => row.readingId === reading!.id)!;
      const expected = expectedPaxafe(seed);
      expect(payload.tivePayload).toBeNull();
      expect(payload.paxafeSensor).toEqual(expected.sensor);
      expect(payload.paxafeLocation).toEqual(expected.location);
      expect(validateSensor(payload.paxafeSensor), seed.name).toBe(true);
      expect(validateLocation(payload.paxafeLocation), seed.name).toBe(true);
    }

    expect(await tableExists('paxafe_sensors')).toBe(false);
    expect(await tableExists('paxafe_locations')).toBe(false);
  });

  it('breaks a timestamp tie in the device details query by the highest id', async () => {
    const migration = readFileSync(join(migrationsFolder, '0001_devices_readings.sql'), 'utf8');
    const latestQuery = /SELECT DISTINCT ON \(device_imei\)[\s\S]*?id DESC/.exec(migration)![0];
    const client = await pool.connect();
    try {
      // A session-only table without the unique key, shadowing the dropped one for the migration's own query.
      await client.query(
        'CREATE TEMP TABLE paxafe_sensors (id bigint, device_imei text, device_id text, provider text, type text, timestamp bigint)',
      );
      await client.query(`INSERT INTO paxafe_sensors VALUES
        (1, '${IMEI_A}', 'LOWER-ID', 'Tive', 'Active', ${T}),
        (2, '${IMEI_A}', 'HIGHER-ID', 'Tive', 'Active', ${T}),
        (3, '${IMEI_A}', 'OLDER', 'Tive', 'Active', ${T - 1})`);
      const { rows } = await client.query(latestQuery);
      expect(rows).toEqual([{ device_imei: IMEI_A, device_id: 'HIGHER-ID', provider: 'Tive', type: 'Active' }]);
    } finally {
      await client.query('DROP TABLE IF EXISTS pg_temp.paxafe_sensors');
      client.release();
    }
  });
});
