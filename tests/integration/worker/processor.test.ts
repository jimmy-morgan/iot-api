import { randomBytes } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMigrateConfig } from '../../../src/config/env.js';
import { createDb } from '../../../src/db/client.js';
import { paxafeLocations, paxafeSensors } from '../../../src/db/schema.js';
import type { TivePayload } from '../../../src/transform/types.js';
import { createProcessor } from '../../../src/worker/processor.js';
import type { PersistOverrides } from '../../../src/worker/persist.js';
import { duplicatePair, uniquePayload } from '../../fixtures/duplicates.js';
import { testDbEnv } from '../global-setup.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 2 }, { warn: () => {} });
const logger = { info: vi.fn(), error: vi.fn() };

function processPayload(payload: TivePayload, persistOverrides?: PersistOverrides) {
  return createProcessor({ db, logger, persistOverrides })({ id: 'job-test', data: payload });
}

async function rowsFor(payload: TivePayload) {
  const sensors = await db.select().from(paxafeSensors).where(eq(paxafeSensors.deviceImei, payload.DeviceId));
  const locations = await db.select().from(paxafeLocations).where(eq(paxafeLocations.deviceImei, payload.DeviceId));
  return { sensors, locations };
}

async function expectNoRows(payload: TivePayload) {
  expect(await rowsFor(payload)).toEqual({ sensors: [], locations: [] });
}

async function expectUnrecoverable(promise: Promise<unknown>, constraint: string) {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(UnrecoverableError);
  expect((error as Error).message).toBe(`persist_conflict:${constraint}`);
}

beforeEach(async () => {
  logger.info.mockClear();
  await db.execute(sql`TRUNCATE paxafe_locations, paxafe_sensors RESTART IDENTITY`);
});

afterAll(async () => {
  await pool.end();
});

describe('worker processor with PostgreSQL', () => {
  it('stores a full reading as a linked sensor and location with every value in its column', async () => {
    const payload = uniquePayload();
    const result = await processPayload(payload);
    expect(result).toMatchObject({ status: 'stored', sensor_uuid: expect.stringMatching(UUID_V7) });

    const { sensors, locations } = await rowsFor(payload);
    expect(sensors).toHaveLength(1);
    expect(locations).toHaveLength(1);
    const [sensor, location] = [sensors[0]!, locations[0]!];
    expect(location.sensorId).toBe(sensor.id);
    expect(sensor.uuid).toMatch(UUID_V7);
    expect(location.uuid).toMatch(UUID_V7);
    expect(location.uuid).not.toBe(sensor.uuid);
    expect(result).toEqual({ status: 'stored', sensor_uuid: sensor.uuid, location_uuid: location.uuid });

    expect(sensor).toMatchObject({
      deviceId: 'A571992',
      deviceImei: payload.DeviceId,
      timestamp: payload.EntryTimeEpoch,
      provider: 'Tive',
      type: 'Active',
      temperature: 10.078125,
      humidity: 38.70000076293945,
      lightLevel: 0,
      accelerometerX: -0.5625,
      accelerometerY: -0.4375,
      accelerometerZ: 0.6875,
      accelerometerMagnitude: 0.9901862198596787,
    });
    expect(location).toMatchObject({
      deviceId: 'A571992',
      deviceImei: payload.DeviceId,
      timestamp: payload.EntryTimeEpoch,
      provider: 'Tive',
      type: 'Active',
      latitude: 40.810562,
      longitude: -73.879285,
      locationAccuracy: 23,
      locationAccuracyCategory: null,
      locationSource: 'WiFi',
      fullAddress: '114 Hunts Point Market, Bronx, NY 10474, USA',
      batteryLevel: 65,
      cellularDbm: -100,
      wifiAccessPoints: 5,
    });
  });

  it('stores null for every missing optional reading and keeps zeros', async () => {
    const payload = uniquePayload();
    const minimal: TivePayload = {
      DeviceId: payload.DeviceId,
      DeviceName: 'D456789',
      EntryTimeEpoch: payload.EntryTimeEpoch,
      Temperature: { Celsius: 0 },
      Location: { Latitude: 0, Longitude: 0 },
    };
    await processPayload(minimal);
    const { sensors, locations } = await rowsFor(minimal);
    expect(sensors[0]).toMatchObject({
      temperature: 0,
      humidity: null,
      lightLevel: null,
      accelerometerX: null,
      accelerometerY: null,
      accelerometerZ: null,
      accelerometerMagnitude: null,
    });
    expect(locations[0]).toMatchObject({
      latitude: 0,
      longitude: 0,
      locationAccuracy: null,
      locationAccuracyCategory: null,
      locationSource: null,
      fullAddress: null,
      batteryLevel: null,
      cellularDbm: null,
      wifiAccessPoints: null,
    });
  });

  it('stores fractional accuracy and battery readings unchanged', async () => {
    const base = uniquePayload();
    const payload = { ...base, Battery: { Percentage: 87.5 }, Location: { ...base.Location, Accuracy: { Meters: 0.4 } } };
    await processPayload(payload);
    const { locations } = await rowsFor(payload);
    expect(locations[0]).toMatchObject({ locationAccuracy: 0.4, batteryLevel: 87.5 });
  });

  it('stores the largest Wi-Fi count the integer column holds', async () => {
    const base = uniquePayload();
    const payload = { ...base, Location: { ...base.Location, WifiAccessPointUsedCount: 2147483647 } };
    await processPayload(payload);
    const { locations } = await rowsFor(payload);
    expect(locations[0]).toMatchObject({ wifiAccessPoints: 2147483647 });
  });

  it('fails unrecoverably on a Wi-Fi count beyond the integer column, before touching the database', async () => {
    const base = uniquePayload();
    const payload = { ...base, Location: { ...base.Location, WifiAccessPointUsedCount: 2147483648 } };
    await expect(processPayload(payload)).rejects.toThrow(new UnrecoverableError('paxafe_validation_failed'));
    await expectNoRows(payload);
  });

  it('fails unrecoverably on text PostgreSQL cannot store, before touching the database', async () => {
    const base = uniquePayload();
    await expect(
      db.execute(
        sql`INSERT INTO paxafe_sensors (device_id, device_imei, timestamp, provider, type) VALUES (${'A571\u0000992'}, ${base.DeviceId}, 1, 'Tive', 'Active')`,
      ),
    ).rejects.toThrow();
    for (const payload of [
      { ...base, DeviceName: 'A571\u0000992' },
      { ...base, Location: { ...base.Location, FormattedAddress: 'Bronx\u0000, NY' } },
    ]) {
      await expect(processPayload(payload)).rejects.toThrow(new UnrecoverableError('paxafe_validation_failed'));
      await expectNoRows(payload);
    }
  });

  it.each([
    ['ASCII', 'A'.repeat(255)],
    ['four-byte', '𝄞'.repeat(255)],
  ])('stores the longest accepted %s device name unchanged', async (_name, name) => {
    const payload = { ...uniquePayload(), DeviceName: name };
    await processPayload(payload);
    const { sensors, locations } = await rowsFor(payload);
    expect(sensors[0]).toMatchObject({ deviceId: name });
    expect(locations[0]).toMatchObject({ deviceId: name });
  });

  it('fails unrecoverably on a device name too long to index, before touching the database', async () => {
    const base = uniquePayload();
    const name = randomBytes(6000).toString('hex');
    await expect(
      db.execute(
        sql`INSERT INTO paxafe_sensors (device_id, device_imei, timestamp, provider, type) VALUES (${name}, ${base.DeviceId}, 1, 'Tive', 'Active')`,
      ),
    ).rejects.toThrow();
    for (const deviceName of [name, '𝄞'.repeat(256)]) {
      const payload = { ...base, DeviceName: deviceName };
      await expect(processPayload(payload)).rejects.toThrow(new UnrecoverableError('paxafe_validation_failed'));
      await expectNoRows(payload);
    }
  });

  it('refuses a row without device_id', async () => {
    await expect(
      db.execute(
        sql`INSERT INTO paxafe_sensors (device_id, device_imei, timestamp, provider, type) VALUES (NULL, '1', 1, 'Tive', 'Active')`,
      ),
    ).rejects.toThrow();
    const { id } = (
      await db
        .insert(paxafeSensors)
        .values({ deviceId: 'x', deviceImei: '2', timestamp: 1, provider: 'Tive', type: 'Active' })
        .returning({ id: paxafeSensors.id })
    )[0]!;
    await expect(
      db.execute(
        sql`INSERT INTO paxafe_locations (sensor_id, device_id, device_imei, timestamp, provider, type, latitude, longitude) VALUES (${id}, NULL, '2', 1, 'Tive', 'Active', 0, 0)`,
      ),
    ).rejects.toThrow();
  });

  it('completes a redelivered reading as a duplicate and keeps one row each', async () => {
    const [first, second] = duplicatePair();
    await processPayload(first);
    await expect(processPayload(second)).resolves.toEqual({ status: 'duplicate' });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ device_imei: first.DeviceId, timestamp: first.EntryTimeEpoch }),
      'duplicate reading skipped',
    );
    const { sensors, locations } = await rowsFor(first);
    expect(sensors).toHaveLength(1);
    expect(locations).toHaveLength(1);
    expect(sensors[0]!.temperature).toBe(10.078125);
  });

  describe('real unique collisions', () => {
    async function storedReading() {
      const payload = uniquePayload();
      await processPayload(payload);
      const { sensors, locations } = await rowsFor(payload);
      return { sensor: sensors[0]!, location: locations[0]! };
    }

    it('fails unrecoverably on a sensor uuid collision', async () => {
      const { sensor } = await storedReading();
      const payload = uniquePayload();
      await expectUnrecoverable(processPayload(payload, { sensorUuid: sensor.uuid }), 'uq_paxafe_sensors_uuid');
      await expectNoRows(payload);
    });

    it('fails unrecoverably on a location uuid collision and rolls back the sensor', async () => {
      const { location } = await storedReading();
      const payload = uniquePayload();
      await expectUnrecoverable(processPayload(payload, { locationUuid: location.uuid }), 'uq_paxafe_locations_uuid');
      await expectNoRows(payload);
    });

    it('fails unrecoverably on a sensor_id collision and rolls back the sensor', async () => {
      const { sensor } = await storedReading();
      const payload = uniquePayload({ EntryTimeEpoch: sensor.timestamp + 1 });
      await expectUnrecoverable(
        processPayload(payload, { locationSensorId: sensor.id }),
        'uq_paxafe_locations_sensor_id',
      );
      await expectNoRows(payload);
    });
  });

  it('rethrows any other database error for BullMQ to retry', async () => {
    const payload = uniquePayload();
    const error = await processPayload(payload, { sensorUuid: 'not-a-uuid' }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    await expectNoRows(payload);
  });

  it('fails unrecoverably when a DTO fails PAXAFE validation, before touching the database', async () => {
    const payload = uniquePayload({ Battery: { Percentage: 150 } });
    await expect(processPayload(payload)).rejects.toThrow(new UnrecoverableError('paxafe_validation_failed'));
    await expectNoRows(payload);
  });
});
