import { UnrecoverableError } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMigrateConfig } from '../../../src/config/env.js';
import { createDb } from '../../../src/db/client.js';
import { paxafeLocations, paxafeSensors } from '../../../src/db/schema.js';
import type { TivePayload } from '../../../src/transform/types.js';
import type { PersistOverrides } from '../../../src/worker/persist.js';
import { createProcessor } from '../../../src/worker/processor.js';
import { duplicatePair, uniquePayload } from '../../fixtures/duplicates.js';
import { sample } from '../../fixtures/sample-expectations.js';
import { testDbEnv } from '../global-setup.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 2 }, { warn: () => {} });
const logger = { info: vi.fn(), error: vi.fn() };

function processPayload(payload: TivePayload, persistOverrides?: PersistOverrides) {
  return createProcessor({ db, logger, persistOverrides })({ id: 'qa-job', data: payload });
}

async function rowsFor(payload: TivePayload) {
  const sensors = await db.select().from(paxafeSensors).where(eq(paxafeSensors.deviceImei, payload.DeviceId));
  const locations = await db.select().from(paxafeLocations).where(eq(paxafeLocations.deviceImei, payload.DeviceId));
  return { sensors, locations };
}

async function rejection(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (err: unknown) => err,
  );
}

beforeEach(async () => {
  logger.info.mockClear();
  await db.execute(sql`TRUNCATE paxafe_locations, paxafe_sensors RESTART IDENTITY`);
});

afterAll(async () => {
  await pool.end();
});

describe('worker persistence acceptance', () => {
  it('TC-14: stores a GPS sample as one linked sensor and location row with numeric ids and database UUIDv7s', async () => {
    const payload: TivePayload = {
      ...sample('GPS Location Shipment'),
      DeviceId: uniquePayload().DeviceId,
    };
    const result = await processPayload(payload);

    const { sensors, locations } = await rowsFor(payload);
    expect(sensors).toHaveLength(1);
    expect(locations).toHaveLength(1);
    const [sensor, location] = [sensors[0]!, locations[0]!];
    expect(result).toEqual({ status: 'stored', sensor_uuid: sensor.uuid, location_uuid: location.uuid });
    expect(typeof sensor.id).toBe('number');
    expect(typeof location.id).toBe('number');
    expect(location.sensorId).toBe(sensor.id);
    expect(sensor.uuid).toMatch(UUID_V7);
    expect(location.uuid).toMatch(UUID_V7);
    expect(location.uuid).not.toBe(sensor.uuid);

    expect(sensor).toMatchObject({
      deviceId: 'B234567',
      deviceImei: payload.DeviceId,
      timestamp: 1739302046000,
      provider: 'Tive',
      type: 'Active',
      temperature: 4.5,
      humidity: 55.3,
      lightLevel: 125.5,
      accelerometerX: 0.125,
      accelerometerY: -0.25,
      accelerometerZ: 0.98,
      accelerometerMagnitude: 1.012,
    });
    expect(location).toMatchObject({
      deviceId: 'B234567',
      deviceImei: payload.DeviceId,
      timestamp: 1739302046000,
      provider: 'Tive',
      type: 'Active',
      latitude: 37.7749,
      longitude: -122.4194,
      locationAccuracy: 5,
      locationAccuracyCategory: null,
      locationSource: 'GPS',
      fullAddress: 'San Francisco, CA 94102, USA',
      batteryLevel: 82,
      cellularDbm: -75,
      wifiAccessPoints: 0,
    });
  });

  it('TC-14: has the unique and lookup indexes the data model names', async () => {
    const constraints = await db.execute(
      sql`SELECT conname FROM pg_constraint WHERE conrelid IN ('paxafe_sensors'::regclass, 'paxafe_locations'::regclass)`,
    );
    expect(constraints.rows.map((row) => row.conname)).toEqual(
      expect.arrayContaining([
        'uq_paxafe_sensors_uuid',
        'uq_paxafe_sensors_imei_ts',
        'uq_paxafe_locations_uuid',
        'uq_paxafe_locations_imei_ts',
        'uq_paxafe_locations_sensor_id',
        'fk_paxafe_locations_sensor_id',
      ]),
    );
    const indexes = await db.execute(
      sql`SELECT indexname FROM pg_indexes WHERE tablename IN ('paxafe_sensors', 'paxafe_locations')`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining(['ix_paxafe_sensors_device_ts', 'ix_paxafe_locations_device_ts']),
    );
  });

  it('TC-15: completes the same (device_imei, timestamp) as a duplicate and keeps the first reading', async () => {
    const [first, second] = duplicatePair();
    await processPayload(first);

    await expect(processPayload(second)).resolves.toEqual({ status: 'duplicate' });
    expect(logger.info).toHaveBeenCalled();
    const { sensors, locations } = await rowsFor(first);
    expect(sensors).toHaveLength(1);
    expect(locations).toHaveLength(1);
    expect(sensors[0]!.temperature).toBe(first.Temperature!.Celsius);
  });

  it('TC-16: fails unrecoverably on uuid and sensor_id collisions and leaves no partial rows', async () => {
    const stored = uniquePayload();
    await processPayload(stored);
    const { sensors, locations } = await rowsFor(stored);
    const [sensor, location] = [sensors[0]!, locations[0]!];

    const attempts: [PersistOverrides, string, TivePayload][] = [
      [{ sensorUuid: sensor.uuid }, 'uq_paxafe_sensors_uuid', uniquePayload()],
      [{ locationUuid: location.uuid }, 'uq_paxafe_locations_uuid', uniquePayload()],
      [{ locationSensorId: sensor.id }, 'uq_paxafe_locations_sensor_id', uniquePayload()],
    ];
    for (const [overrides, constraint, payload] of attempts) {
      const error = await rejection(processPayload(payload, overrides));
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toContain(constraint);
      expect(await rowsFor(payload)).toEqual({ sensors: [], locations: [] });
    }
  });

  it('TC-16: rethrows other database errors as retryable and stops unmappable payloads as unrecoverable', async () => {
    const retryable = uniquePayload();
    const dbError = await rejection(processPayload(retryable, { sensorUuid: 'not-a-uuid' }));
    expect(dbError).toBeInstanceOf(Error);
    expect(dbError).not.toBeInstanceOf(UnrecoverableError);

    const invalid = uniquePayload({ Battery: { Percentage: 150 } });
    const validationError = await rejection(processPayload(invalid));
    expect(validationError).toBeInstanceOf(UnrecoverableError);

    expect(await rowsFor(retryable)).toEqual({ sensors: [], locations: [] });
    expect(await rowsFor(invalid)).toEqual({ sensors: [], locations: [] });
  });
});
