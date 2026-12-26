import { UnrecoverableError } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMigrateConfig } from '../../../src/config/env.js';
import { createDb } from '../../../src/db/client.js';
import { devices, readings } from '../../../src/db/schema.js';
import { providerIdOf } from '../helpers.js';
import type { TivePayload } from '../../../src/transform/types.js';
import type { PersistOverrides } from '../../../src/worker/persist.js';
import { createProcessor } from '../../../src/worker/processor.js';
import { duplicatePair, uniquePayload } from '../../fixtures/duplicates.js';
import { sample } from '../../fixtures/sample-expectations.js';
import { testDbEnv } from '../global-setup.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 2 }, { warn: () => {} });
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function processPayload(payload: TivePayload, persistOverrides?: PersistOverrides) {
  return createProcessor({ db, logger, persistOverrides })({ id: 'qa-job', data: payload });
}

async function rowsFor(payload: TivePayload) {
  const found = await db.select().from(devices).where(eq(devices.imei, payload.DeviceId));
  const stored = found[0] ? await db.select().from(readings).where(eq(readings.deviceId, found[0].id)) : [];
  return { devices: found, readings: stored };
}

async function rejection(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (err: unknown) => err,
  );
}

beforeEach(async () => {
  logger.info.mockClear();
  await db.execute(sql`TRUNCATE reading_payloads, readings, devices RESTART IDENTITY`);
});

afterAll(async () => {
  await pool.end();
});

describe('worker persistence acceptance', () => {
  it('TC-14: stores a GPS sample as one device and one linked reading with numeric ids and database UUIDv7s', async () => {
    const payload: TivePayload = {
      ...sample('GPS Location Shipment'),
      DeviceId: uniquePayload().DeviceId,
    };
    const result = await processPayload(payload);

    const { devices: found, readings: stored } = await rowsFor(payload);
    expect(found).toHaveLength(1);
    expect(stored).toHaveLength(1);
    const [device, reading] = [found[0]!, stored[0]!];
    expect(result).toEqual({ status: 'stored', device_uuid: device.uuid, reading_uuid: reading.uuid });
    expect(typeof device.id).toBe('number');
    expect(typeof reading.id).toBe('number');
    expect(reading.deviceId).toBe(device.id);
    expect(device.uuid).toMatch(UUID_V7);
    expect(reading.uuid).toMatch(UUID_V7);

    expect(device).toMatchObject({
      imei: payload.DeviceId,
      name: 'B234567',
      providerId: await providerIdOf(db, 'Tive'),
      type: 'Active',
      firstSeenAt: 1739302046000,
      lastSeenAt: 1739302046000,
    });
    expect(reading).toMatchObject({
      timestamp: 1739302046000,
      temperature: 4.5,
      humidity: 55.3,
      lightLevel: 125.5,
      accelerometerX: 0.125,
      accelerometerY: -0.25,
      accelerometerZ: 0.98,
      accelerometerMagnitude: 1.012,
      latitude: 37.7749,
      longitude: -122.4194,
      locationAccuracy: 5,
      locationAccuracyCategory: 'High',
      locationSource: 'GPS',
      fullAddress: 'San Francisco, CA 94102, USA',
      batteryLevel: 82,
      cellularDbm: -75,
      wifiAccessPoints: 0,
    });
  });

  it('TC-14: has the unique, foreign-key and spatial indexes the data model names', async () => {
    const constraints = await db.execute(
      sql`SELECT conname FROM pg_constraint WHERE conrelid IN ('devices'::regclass, 'readings'::regclass, 'reading_payloads'::regclass)`,
    );
    expect(constraints.rows.map((row) => row.conname)).toEqual(
      expect.arrayContaining([
        'uq_devices_uuid',
        'uq_devices_imei',
        'ck_devices_name_length',
        'ck_devices_type',
        'fk_devices_provider_id',
        'ck_readings_location_source',
        'ck_readings_location_accuracy_category',
      'ck_readings_battery_level',
        'uq_readings_uuid',
        'uq_readings_device_ts',
        'fk_readings_device_id',
        'fk_reading_payloads_reading_id',
      ]),
    );
    const indexes = await db.execute(sql`SELECT indexname FROM pg_indexes WHERE tablename = 'readings'`);
    expect(indexes.rows.map((row) => row.indexname)).toEqual(expect.arrayContaining(['ix_readings_location']));
  });

  it('TC-15: completes the same (device, timestamp) with other values as a conflict and keeps the first reading', async () => {
    const [first, second] = duplicatePair();
    await processPayload(first);

    await expect(processPayload(second)).resolves.toMatchObject({ status: 'conflict' });
    await expect(processPayload(first)).resolves.toMatchObject({ status: 'duplicate' });
    expect(logger.info).toHaveBeenCalled();
    const { devices: found, readings: stored } = await rowsFor(first);
    expect(found).toHaveLength(1);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.temperature).toBe(10.08);
  });

  it('TC-16: fails unrecoverably on uuid collisions and leaves no partial rows', async () => {
    const stored = uniquePayload();
    await processPayload(stored);
    const { devices: found, readings: storedReadings } = await rowsFor(stored);

    const attempts: [PersistOverrides, string, TivePayload][] = [
      [{ deviceUuid: found[0]!.uuid }, 'uq_devices_uuid', uniquePayload()],
      [{ readingUuid: storedReadings[0]!.uuid }, 'uq_readings_uuid', uniquePayload()],
    ];
    for (const [overrides, constraint, payload] of attempts) {
      const error = await rejection(processPayload(payload, overrides));
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect((error as Error).message).toContain(constraint);
      expect(await rowsFor(payload)).toEqual({ devices: [], readings: [] });
    }
  });

  it('TC-16: dead-letters permanent database errors and stops unmappable payloads as unrecoverable', async () => {
    const retryable = uniquePayload();
    const dbError = await rejection(processPayload(retryable, { readingUuid: 'not-a-uuid' }));
    expect(dbError).toEqual(new UnrecoverableError('persist_rejected'));

    const invalid = uniquePayload({ Battery: { Percentage: 150 } });
    const validationError = await rejection(processPayload(invalid));
    expect(validationError).toBeInstanceOf(UnrecoverableError);

    expect(await rowsFor(retryable)).toEqual({ devices: [], readings: [] });
    expect(await rowsFor(invalid)).toEqual({ devices: [], readings: [] });
  });
});
