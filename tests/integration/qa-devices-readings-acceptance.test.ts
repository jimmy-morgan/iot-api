import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadApiConfig, loadMigrateConfig } from '../../src/config/env.js';
import { createDb } from '../../src/db/client.js';
import { devices, quarantinedPayloads, readingPayloads, readings } from '../../src/db/schema.js';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from '../../src/lib/valkey.js';
import { toPaxafe } from '../../src/transform/tive-to-paxafe.js';
import type { TivePayload } from '../../src/transform/types.js';
import { validateLocation, validateSensor } from '../../src/validation/paxafe.js';
import { createProcessor } from '../../src/worker/processor.js';
import { uniquePayload } from '../fixtures/duplicates.js';
import { testDbEnv } from './global-setup.js';
import { API_KEY, buildTestApp, jsonHeaders, testApiConfig, type TestApp } from './helpers.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));

const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 8 }, { warn: () => {} });
const processor = createProcessor({ db, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
const processPayload = (payload: TivePayload) => processor({ id: 'qa-iot-2', data: payload });

async function rowsFor(imei: string) {
  const [device] = await db.select().from(devices).where(eq(devices.imei, imei));
  const deviceReadings = device
    ? await db.select().from(readings).where(eq(readings.deviceId, device.id)).orderBy(asc(readings.timestamp))
    : [];
  const payloads = deviceReadings.length
    ? await db
        .select()
        .from(readingPayloads)
        .where(inArray(readingPayloads.readingId, deviceReadings.map((reading) => reading.id)))
    : [];
  return { device, readings: deviceReadings, payloads };
}

let testApp: TestApp;
let workerConnection: Redis;

const get = (url: string, headers: Record<string, string> = { 'x-api-key': API_KEY }) =>
  testApp.app.inject({ method: 'GET', url, headers });

const postWebhook = (payload: TivePayload) =>
  testApp.app.inject({ method: 'POST', url: '/api/webhook/tive', headers: jsonHeaders(), payload: JSON.stringify(payload) });

async function processJobs(jobIds: string[]) {
  const pending = new Set(jobIds);
  const worker = new Worker<TivePayload>(testApp.queueName, (job: Job<TivePayload>) => processor(job), {
    connection: workerConnection,
    autorun: false,
  });
  const finished = new Promise<void>((resolve) => {
    const settle = (job: Job | undefined) => {
      pending.delete(job?.id ?? '');
      if (pending.size === 0) resolve();
    };
    worker.on('completed', settle);
    worker.on('failed', settle);
  });
  void worker.run();
  await finished;
  await worker.close();
}

beforeAll(async () => {
  testApp = await buildTestApp({ JOB_ATTEMPTS: '1', JOB_BACKOFF_MS: '1' }, { db });
  workerConnection = createValkeyClient(testApiConfig(), 'worker', { warn: () => {} });
  await waitUntilReady(workerConnection, 5000);
});

afterAll(async () => {
  await testApp.cleanup();
  await closeValkeyClient(workerConnection);
  await pool.end();
});

describe('worker stores devices, readings and reading_payloads', () => {
  it('TC-1: a new IMEI creates its device, a second payload reuses it, and each reading gets its JSON documents', async () => {
    const first = uniquePayload();
    const second = { ...first, EntryTimeEpoch: first.EntryTimeEpoch + 60_000 };

    const firstResult = await processPayload(first);
    const secondResult = await processPayload(second);

    expect(firstResult).toEqual({
      status: 'stored',
      device_uuid: expect.stringMatching(UUID_V7),
      reading_uuid: expect.stringMatching(UUID_V7),
    });
    expect(secondResult).toMatchObject({ status: 'stored', device_uuid: (firstResult as { device_uuid: string }).device_uuid });

    const { device, readings: stored, payloads } = await rowsFor(first.DeviceId);
    expect(device).toMatchObject({
      imei: first.DeviceId,
      name: first.DeviceName,
      provider: 'Tive',
      type: 'Active',
      firstSeenAt: first.EntryTimeEpoch,
      lastSeenAt: second.EntryTimeEpoch,
    });
    expect(stored.map((reading) => reading.uuid)).toEqual([
      (firstResult as { reading_uuid: string }).reading_uuid,
      (secondResult as { reading_uuid: string }).reading_uuid,
    ]);
    expect(stored.every((reading) => reading.deviceId === device!.id)).toBe(true);
    expect(payloads).toHaveLength(2);

    const firstPayloads = payloads.find((row) => row.readingId === stored[0]!.id)!;
    const expected = toPaxafe(first);
    expect(firstPayloads.tivePayload).toEqual(first);
    expect(firstPayloads.paxafeSensor).toEqual(expected.sensor);
    expect(firstPayloads.paxafeLocation).toEqual(expected.location);
    expect(validateSensor(firstPayloads.paxafeSensor)).toBe(true);
    expect(validateLocation(firstPayloads.paxafeLocation)).toBe(true);
  });

  it('TC-2: first write wins; an identical redelivery is a duplicate and a different one a quarantined conflict', async () => {
    const first = uniquePayload();
    await processPayload(first);
    const before = await rowsFor(first.DeviceId);
    const readingUuid = before.readings[0]!.uuid;

    const changed = { ...first, DeviceName: 'QA-RENAMED', Temperature: { Celsius: -3.5 } };
    expect(await processPayload(changed)).toEqual({
      status: 'conflict',
      reading_uuid: readingUuid,
      quarantine_uuid: expect.any(String),
    });
    expect(await processPayload(first)).toEqual({ status: 'duplicate', reading_uuid: readingUuid });

    const [conflict] = await db
      .select()
      .from(quarantinedPayloads)
      .where(eq(quarantinedPayloads.deviceImei, first.DeviceId));
    expect(conflict).toMatchObject({
      stage: 'conflict',
      reason: `conflicts_with_reading:${readingUuid}`,
      body: changed,
      receiveCount: 1,
    });

    const after = await rowsFor(first.DeviceId);
    expect(after.readings).toHaveLength(1);
    expect(after.readings[0]).toMatchObject({ uuid: readingUuid, temperature: 10.08 });
    expect(after.payloads).toHaveLength(1);
    expect(after.payloads[0]!.tivePayload).toEqual(first);
    expect(after.device).toEqual(before.device);
  });

  it('TC-3: an older payload delivered after a newer one is stored but keeps the newer device details', async () => {
    const newer = uniquePayload({ DeviceName: 'QA-NEWER' });
    const older = { ...newer, DeviceName: 'QA-OLDER', EntryTimeEpoch: newer.EntryTimeEpoch - 3_600_000 };

    const newerResult = await processPayload(newer);
    const olderResult = await processPayload(older);

    expect(olderResult).toMatchObject({
      status: 'stored',
      device_uuid: (newerResult as { device_uuid: string }).device_uuid,
    });
    const { device, readings: stored } = await rowsFor(newer.DeviceId);
    expect(device).toMatchObject({
      name: 'QA-NEWER',
      provider: 'Tive',
      type: 'Active',
      lastSeenAt: newer.EntryTimeEpoch,
      firstSeenAt: older.EntryTimeEpoch,
    });
    expect(stored.map((reading) => reading.timestamp)).toEqual([older.EntryTimeEpoch, newer.EntryTimeEpoch]);
  });

  it('TC-4: concurrent first payloads from a new IMEI create exactly one device', async () => {
    const base = uniquePayload();
    const payloads = [0, 1, 2, 3, 4].map((i) => ({ ...base, EntryTimeEpoch: base.EntryTimeEpoch + i * 1000 }));

    const results = await Promise.all(payloads.map(processPayload));

    expect(results.every((result) => result.status === 'stored')).toBe(true);
    expect(new Set(results.map((result) => (result as { device_uuid: string }).device_uuid)).size).toBe(1);
    expect(await db.select().from(devices).where(eq(devices.imei, base.DeviceId))).toHaveLength(1);
    const { device, readings: stored } = await rowsFor(base.DeviceId);
    expect(stored).toHaveLength(5);
    expect(device).toMatchObject({ firstSeenAt: base.EntryTimeEpoch, lastSeenAt: base.EntryTimeEpoch + 4000 });
  });

  it('TC-5: zeros stay zero, nulls stay null and fractional accuracy and battery round to integers', async () => {
    const base = uniquePayload();
    const zeros: TivePayload = {
      ...base,
      Temperature: { Celsius: 0 },
      Humidity: { Percentage: 0 },
      Light: { Lux: 0 },
      Battery: { Percentage: 0 },
      Location: { ...base.Location, Latitude: 0, Longitude: 0, Accuracy: { Meters: 0 }, WifiAccessPointUsedCount: 0 },
    };
    const nulls: TivePayload = {
      ...base,
      EntryTimeEpoch: base.EntryTimeEpoch + 1000,
      Temperature: { Celsius: null },
      Humidity: null,
      Light: null,
      Accelerometer: null,
      Battery: null,
    };
    const fractions: TivePayload = {
      ...base,
      EntryTimeEpoch: base.EntryTimeEpoch + 2000,
      Battery: { Percentage: 87.5 },
      Location: { ...base.Location, Accuracy: { Meters: 0.4 } },
    };
    for (const payload of [zeros, nulls, fractions]) expect(await processPayload(payload)).toMatchObject({ status: 'stored' });

    const [zeroRow, nullRow, fractionRow] = (await rowsFor(base.DeviceId)).readings;
    expect(zeroRow).toMatchObject({
      temperature: 0,
      humidity: 0,
      lightLevel: 0,
      batteryLevel: 0,
      latitude: 0,
      longitude: 0,
      locationAccuracy: 0,
      wifiAccessPoints: 0,
    });
    expect(nullRow).toMatchObject({
      temperature: null,
      humidity: null,
      lightLevel: null,
      accelerometerX: null,
      accelerometerY: null,
      accelerometerZ: null,
      accelerometerMagnitude: null,
      batteryLevel: null,
    });
    expect(fractionRow).toMatchObject({ locationAccuracy: 0, batteryLevel: 88 });
  });

  it('TC-6: location is the point at longitude, latitude and an ST_DWithin radius query returns exactly the readings inside', async () => {
    const base = uniquePayload();
    const lat = 40.810562;
    const lon = -73.879285;
    const at = (i: number, latitude: number) => ({
      ...base,
      EntryTimeEpoch: base.EntryTimeEpoch + i * 1000,
      Location: { ...base.Location, Latitude: latitude, Longitude: lon },
    });
    // About 0 m, 556 m and 5.6 km north of the centre.
    for (const payload of [at(0, lat), at(1, lat + 0.005), at(2, lat + 0.05)]) await processPayload(payload);
    const { device } = await rowsFor(base.DeviceId);

    const points = await db.execute<{ timestamp: string; geojson: string }>(sql`
      SELECT timestamp, ST_AsGeoJSON(location) AS geojson FROM readings
      WHERE device_id = ${device!.id} ORDER BY timestamp`);
    expect(JSON.parse(points.rows[0]!.geojson)).toEqual({ type: 'Point', coordinates: [lon, lat] });

    const inside = await db.execute<{ timestamp: string }>(sql`
      SELECT timestamp FROM readings
      WHERE device_id = ${device!.id}
        AND ST_DWithin(location, ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography, 1000)
      ORDER BY timestamp`);
    expect(inside.rows.map((row) => Number(row.timestamp))).toEqual([base.EntryTimeEpoch, base.EntryTimeEpoch + 1000]);
  });

  it('TC-7: devices.name is limited to 255 characters and readings.location has the GiST index', async () => {
    await expect(
      db.insert(devices).values({
        imei: uniquePayload().DeviceId,
        name: 'n'.repeat(256),
        provider: 'Tive',
        type: 'Active',
        firstSeenAt: 1,
        lastSeenAt: 1,
      }),
    ).rejects.toMatchObject({ cause: { constraint: 'ck_devices_name_length' } });

    const index = await db.execute<{ indexdef: string }>(
      sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'readings' AND indexname = 'ix_readings_location'`,
    );
    expect(index.rows[0]?.indexdef).toMatch(/USING gist \(location\)/);
  });

  it('TC-8: a failing payloads insert rolls back the reading and the device change, and the job is retried', async () => {
    const older = uniquePayload({ DeviceName: 'QA-BEFORE' });
    await processPayload(older);
    const before = await rowsFor(older.DeviceId);

    // jsonb refuses U+0000, which only reading_payloads.tive_payload receives.
    const newer = { ...older, DeviceName: 'QA-AFTER', EntityName: 'qa\u0000entity', EntryTimeEpoch: older.EntryTimeEpoch + 60_000 };
    const error = await processPayload(newer).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    const after = await rowsFor(older.DeviceId);
    expect(after.readings).toHaveLength(1);
    expect(after.payloads).toHaveLength(1);
    expect(after.device).toEqual(before.device);
  });
});

describe('inspection endpoints', () => {
  it('TC-9: every inspection endpoint is 401 without the key or with a wrong one, and shares the webhook rate limit', async () => {
    const routes = [
      `/api/jobs/tive-${'0'.repeat(64)}`,
      '/api/readings',
      '/api/readings/019b4f2e-0000-7000-8000-000000000000',
      '/api/devices/863257063350583/readings',
    ];
    for (const url of routes) {
      for (const headers of [{}, { 'x-api-key': 'qa-wrong-key' }] as Record<string, string>[]) {
        const response = await get(url, headers);
        expect(response.statusCode, url).toBe(401);
        expect(response.json()).toEqual({ error: 'unauthorized' });
      }
    }

    const limited = await buildTestApp({ RATE_LIMIT_MAX: '2' }, { db });
    try {
      for (let i = 0; i < 2; i++) {
        const sent = await limited.app.inject({
          method: 'POST',
          url: '/api/webhook/tive',
          headers: jsonHeaders(),
          payload: JSON.stringify(uniquePayload()),
        });
        expect(sent.statusCode).toBe(202);
      }
      const response = await limited.app.inject({ method: 'GET', url: '/api/readings', headers: { 'x-api-key': API_KEY } });
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBeDefined();
    } finally {
      await limited.cleanup();
    }
  });

  it('TC-10: a job reports stored with its reading, a redelivery keeps the same job_id and one reading, and after removal it is a duplicate', async () => {
    const payload = uniquePayload();
    const jobId = (await postWebhook(payload)).json().job_id as string;
    expect((await get(`/api/jobs/${jobId}`)).json()).toEqual({ job_id: jobId, state: 'waiting', outcome: null });

    await processJobs([jobId]);
    const status = (await get(`/api/jobs/${jobId}`)).json();
    expect(status).toEqual({
      job_id: jobId,
      state: 'completed',
      outcome: 'stored',
      device_uuid: expect.stringMatching(UUID_V7),
      reading_uuid: expect.stringMatching(UUID_V7),
    });

    expect((await postWebhook(payload)).json().job_id).toBe(jobId);
    expect((await get(`/api/jobs/${jobId}`)).json()).toMatchObject({ outcome: 'stored', reading_uuid: status.reading_uuid });
    const listed = (await get('/api/readings?limit=100')).json().readings as { device: { imei: string } }[];
    expect(listed.filter((reading) => reading.device.imei === payload.DeviceId)).toHaveLength(1);

    await testApp.app.clients.queue.remove(jobId);
    expect((await postWebhook(payload)).json().job_id).toBe(jobId);
    await processJobs([jobId]);
    expect((await get(`/api/jobs/${jobId}`)).json()).toMatchObject({ state: 'completed', outcome: 'duplicate' });
    const deviceReadings = (await get(`/api/devices/${payload.DeviceId}/readings`)).json().readings as { uuid: string }[];
    expect(deviceReadings.map((reading) => reading.uuid)).toEqual([status.reading_uuid]);

    const unknown = await get(`/api/jobs/tive-${'f'.repeat(64)}`);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'not_found' });
    expect((await get('/api/jobs/tive-xyz')).statusCode).toBe(400);
  });

  it('TC-11: GET /api/readings/:uuid returns the device, the reading, its GeoJSON point and its three JSON documents', async () => {
    const payload = uniquePayload({ DeviceName: 'QA-INSPECT' });
    const result = (await processPayload(payload)) as { device_uuid: string; reading_uuid: string };

    const response = await get(`/api/readings/${result.reading_uuid}`);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    const expected = toPaxafe(payload);
    expect(body).toMatchObject({
      uuid: result.reading_uuid,
      timestamp: payload.EntryTimeEpoch,
      temperature: 10.08,
      latitude: 40.810562,
      longitude: -73.879285,
      location_accuracy: 23,
      battery_level: 65,
      wifi_access_points: 5,
      location: { type: 'Point', coordinates: [-73.879285, 40.810562] },
      device: {
        uuid: result.device_uuid,
        imei: payload.DeviceId,
        name: 'QA-INSPECT',
        provider: 'Tive',
        type: 'Active',
        first_seen_at: payload.EntryTimeEpoch,
        last_seen_at: payload.EntryTimeEpoch,
      },
      payloads: { tive_payload: payload, paxafe_sensor: expected.sensor, paxafe_location: expected.location },
    });
    expect(body).not.toHaveProperty('id');
    expect(body.device).not.toHaveProperty('id');

    const unknown = await get('/api/readings/019b4f2e-0000-7000-8000-00000000abcd');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'not_found' });
    expect((await get('/api/readings/not-a-uuid')).statusCode).toBe(400);
  });

  it('TC-12: reading lists are newest first, limit defaults to 20 and is capped at 100, and an unknown IMEI is 404', async () => {
    const base = uniquePayload();
    const stored: string[] = [];
    for (let i = 0; i < 22; i++) {
      // Older timestamps are stored later, so storage order and time order differ.
      const result = await processPayload({ ...base, EntryTimeEpoch: base.EntryTimeEpoch - i * 1000 });
      stored.push((result as { reading_uuid: string }).reading_uuid);
    }

    const latest = (await get('/api/readings')).json().readings as { uuid: string }[];
    expect(latest.map((reading) => reading.uuid)).toEqual(stored.slice(2).reverse());
    expect((await get('/api/readings?limit=100')).statusCode).toBe(200);
    for (const limit of ['0', '101', '1.5', 'abc']) {
      const response = await get(`/api/readings?limit=${limit}`);
      expect(response.statusCode, limit).toBe(400);
      expect(response.json()).toMatchObject({ error: 'validation_failed' });
    }

    const byDevice = (await get(`/api/devices/${base.DeviceId}/readings?limit=3`)).json().readings as { timestamp: number }[];
    expect(byDevice.map((reading) => reading.timestamp)).toEqual([
      base.EntryTimeEpoch,
      base.EntryTimeEpoch - 1000,
      base.EntryTimeEpoch - 2000,
    ]);
    const unknown = await get(`/api/devices/${uniquePayload().DeviceId}/readings`);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toEqual({ error: 'not_found' });
    expect((await get('/api/devices/12ab/readings')).statusCode).toBe(400);
  });

  it('TC-13: the API requires the PostgreSQL settings it now reads from', () => {
    const env: Record<string, string | undefined> = {
      ...testDbEnv(),
      HOST: '127.0.0.1',
      PORT: '3000',
      TIVE_API_KEY: API_KEY,
      VALKEY_CONNECT_TIMEOUT_MS: '2000',
      VALKEY_COMMAND_TIMEOUT_MS: '1000',
      RATE_LIMIT_MAX: '10',
      RATE_LIMIT_WINDOW_MS: '60000',
      JOB_ATTEMPTS: '1',
      JOB_BACKOFF_MS: '1',
      QUEUE_UI_ENABLED: 'false',
      DATABASE_POOL_MAX: '4',
    };
    expect(loadApiConfig(env)).toMatchObject({ DATABASE_POOL_MAX: 4 });
    for (const name of ['POSTGRES_HOST', 'POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB', 'DATABASE_POOL_MAX']) {
      const { [name]: _removed, ...missing } = env;
      expect(() => loadApiConfig(missing), name).toThrow(name);
    }
  });
});

interface OldRow {
  imei: string;
  name: string;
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

async function resetToInitialSchema() {
  await db.execute(sql`DROP EXTENSION IF EXISTS postgis CASCADE`);
  await db.execute(sql`DROP SCHEMA public CASCADE`);
  await db.execute(sql`CREATE SCHEMA public`);
  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`);
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  const folder = mkdtempSync(join(tmpdir(), 'qa-iot-2-migrations-'));
  try {
    mkdirSync(join(folder, 'meta'));
    copyFileSync(join(migrationsFolder, '0000_init.sql'), join(folder, '0000_init.sql'));
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: [journal.entries[0]] }));
    await migrate(db, { migrationsFolder: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const postgisInstalled = async () =>
  (await db.execute(sql`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`)).rows.length === 1;

const tableExists = async (name: string) =>
  (await db.execute<{ found: boolean }>(sql`SELECT to_regclass(${`public.${name}`}) IS NOT NULL AS found`)).rows[0]!.found;

async function insertOld(row: OldRow): Promise<string> {
  const [x, y, z, g] = row.accelerometer;
  const sensor = await db.execute<{ id: string; uuid: string }>(sql`
    INSERT INTO paxafe_sensors (device_id, device_imei, timestamp, provider, type, temperature, humidity, light_level,
      accelerometer_x, accelerometer_y, accelerometer_z, accelerometer_magnitude)
    VALUES (${row.name}, ${row.imei}, ${row.timestamp}, 'Tive', ${row.type}, ${row.temperature}, ${row.humidity},
      ${row.light}, ${x}, ${y}, ${z}, ${g})
    RETURNING id, uuid`);
  const { id, uuid } = sensor.rows[0]!;
  await db.execute(sql`
    INSERT INTO paxafe_locations (sensor_id, device_id, device_imei, timestamp, provider, type, latitude, longitude,
      location_accuracy, location_source, full_address, battery_level, cellular_dbm, wifi_access_points)
    VALUES (${id}, ${row.name}, ${row.imei}, ${row.timestamp}, 'Tive', ${row.type}, ${row.latitude}, ${row.longitude},
      ${row.accuracy}, ${row.source}, ${row.address}, ${row.battery}, ${row.dbm}, ${row.wifi})`);
  return uuid;
}

describe('devices_readings migration', () => {
  it('TC-14: applies to an empty database where the postgis extension has not been created', async () => {
    await resetToInitialSchema();
    expect(await postgisInstalled()).toBe(false);

    await migrate(db, { migrationsFolder });

    expect(await postgisInstalled()).toBe(true);
    expect(await db.select().from(devices)).toEqual([]);
    expect(await db.select().from(readings)).toEqual([]);
    expect(await db.select().from(readingPayloads)).toEqual([]);
    expect(await tableExists('paxafe_sensors')).toBe(false);
    expect(await tableExists('paxafe_locations')).toBe(false);
  });

  it('TC-15: a populated database keeps every reading, links it to its device and rebuilds valid PAXAFE JSON', async () => {
    await resetToInitialSchema();
    const T = 1_750_000_000_000;
    const imeiA = '200000000000001';
    const imeiB = '200000000000002';
    const full: OldRow = {
      imei: imeiA,
      name: 'QA-LATEST',
      type: 'Active',
      timestamp: T + 3000,
      temperature: 4.25,
      humidity: 51.5,
      light: 12.5,
      accelerometer: [0.1, -0.2, 0.9, 0.93],
      latitude: 51.5007,
      longitude: -0.1246,
      accuracy: 23,
      source: 'GPS',
      address: 'Westminster, London',
      battery: 65,
      dbm: -90,
      wifi: 3,
    };
    // Inserted newest first, so the latest timestamp has the lowest id.
    const rows: OldRow[] = [
      full,
      {
        ...full,
        name: 'QA-EARLIEST',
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
        name: 'QA-MIDDLE',
        timestamp: T + 2000,
        temperature: 0,
        humidity: 0,
        light: 0,
        accelerometer: [0, null, 0, null],
        latitude: 0,
        longitude: 0,
        accuracy: 0,
        battery: 0,
        wifi: 0,
      },
      { ...full, imei: imeiB, name: 'QA-FRACTIONS', timestamp: T + 9000, accuracy: 0.4, battery: 87.5 },
    ];
    const uuids: string[] = [];
    for (const row of rows) uuids.push(await insertOld(row));

    await migrate(db, { migrationsFolder });

    const storedDevices = await db.select().from(devices).orderBy(asc(devices.imei));
    expect(storedDevices).toHaveLength(2);
    expect(storedDevices[0]).toMatchObject({
      imei: imeiA,
      name: 'QA-LATEST',
      provider: 'Tive',
      type: 'Active',
      firstSeenAt: T + 1000,
      lastSeenAt: T + 3000,
    });
    expect(storedDevices[1]).toMatchObject({ imei: imeiB, name: 'QA-FRACTIONS', firstSeenAt: T + 9000, lastSeenAt: T + 9000 });

    const storedReadings = await db.select().from(readings);
    const payloads = await db.select().from(readingPayloads);
    expect(storedReadings).toHaveLength(rows.length);
    expect(payloads).toHaveLength(rows.length);

    const shape = toPaxafe(uniquePayload());
    rows.forEach((row, i) => {
      const reading = storedReadings.find((stored) => stored.uuid === uuids[i]);
      const [x, y, z, g] = row.accelerometer;
      expect(reading, row.name).toMatchObject({
        deviceId: storedDevices.find((device) => device.imei === row.imei)!.id,
        timestamp: row.timestamp,
        temperature: row.temperature,
        humidity: row.humidity,
        lightLevel: row.light,
        accelerometerX: x,
        accelerometerY: y,
        accelerometerZ: z,
        accelerometerMagnitude: g,
        latitude: row.latitude,
        longitude: row.longitude,
        locationAccuracy: row.accuracy === null ? null : Math.round(row.accuracy),
        locationSource: row.source,
        fullAddress: row.address,
        batteryLevel: row.battery === null ? null : Math.round(row.battery),
        cellularDbm: row.dbm,
        wifiAccessPoints: row.wifi,
      });

      const identity = { device_id: row.name, device_imei: row.imei, timestamp: row.timestamp, provider: 'Tive', type: row.type };
      const documents = payloads.find((payload) => payload.readingId === reading!.id)!;
      expect(documents.tivePayload).toBeNull();
      expect(documents.paxafeSensor).toEqual({
        ...identity,
        temperature: row.temperature,
        humidity: row.humidity,
        light_level: row.light,
        accelerometer: row.accelerometer.every((value) => value === null) ? null : { x, y, z, magnitude: g },
      });
      expect(documents.paxafeLocation).toEqual({
        ...identity,
        latitude: row.latitude,
        longitude: row.longitude,
        location_accuracy: row.accuracy === null ? null : Math.round(row.accuracy),
        location_accuracy_category: null,
        location_source: row.source,
        address: { full_address: row.address },
        battery_level: row.battery === null ? null : Math.round(row.battery),
        cellular_dbm: row.dbm,
        wifi_access_points: row.wifi,
      });
      // Migrated documents keep the fields they had; the transform has since added optional ones.
      expect(Object.keys(shape.sensor)).toEqual(expect.arrayContaining(Object.keys(documents.paxafeSensor)));
      expect(Object.keys(shape.location)).toEqual(expect.arrayContaining(Object.keys(documents.paxafeLocation)));
      expect(validateSensor(documents.paxafeSensor), row.name).toBe(true);
      expect(validateLocation(documents.paxafeLocation), row.name).toBe(true);
    });

    expect(await tableExists('paxafe_sensors')).toBe(false);
    expect(await tableExists('paxafe_locations')).toBe(false);
  });

  it("TC-16: the migration's device details query breaks a timestamp tie by the highest id", async () => {
    // The old unique key forbids two rows with one IMEI and timestamp, so the query runs on a table without it.
    const migration = readFileSync(join(migrationsFolder, '0001_devices_readings.sql'), 'utf8');
    const latestQuery = /SELECT DISTINCT ON \(device_imei\)[\s\S]*?id DESC/.exec(migration)![0];
    const client = await pool.connect();
    try {
      await client.query(
        'CREATE TEMP TABLE paxafe_sensors (id bigint, device_imei text, device_id text, provider text, type text, timestamp bigint)',
      );
      await client.query(`INSERT INTO paxafe_sensors VALUES
        (7, '300000000000001', 'QA-HIGH-ID', 'Tive', 'Active', 1000),
        (3, '300000000000001', 'QA-LOW-ID', 'Tive', 'Passive', 1000),
        (9, '300000000000001', 'QA-OLDER', 'Tive', 'Active', 999)`);
      const { rows } = await client.query(latestQuery);
      expect(rows).toEqual([{ device_imei: '300000000000001', device_id: 'QA-HIGH-ID', provider: 'Tive', type: 'Active' }]);
    } finally {
      await client.query('DROP TABLE IF EXISTS pg_temp.paxafe_sensors');
      client.release();
    }
  });
});
