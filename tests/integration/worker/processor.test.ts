import { randomBytes } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMigrateConfig } from '../../../src/config/env.js';
import { createDb } from '../../../src/db/client.js';
import { providerIdOf } from '../helpers.js';
import { devices, providerIdFor, quarantinedPayloads, readingPayloads, readings } from '../../../src/db/schema.js';
import { toPaxafe } from '../../../src/transform/tive-to-paxafe.js';
import type { TivePayload } from '../../../src/transform/types.js';
import { validateLocation, validateSensor } from '../../../src/validation/paxafe.js';
import { createProcessor } from '../../../src/worker/processor.js';
import type { PersistOverrides } from '../../../src/worker/persist.js';
import { duplicatePair, uniquePayload } from '../../fixtures/duplicates.js';
import { testDbEnv } from '../global-setup.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const { db, pool } = createDb({ ...loadMigrateConfig(testDbEnv()), DATABASE_POOL_MAX: 4 }, { warn: () => {} });
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function processPayload(payload: TivePayload, persistOverrides?: PersistOverrides) {
  return createProcessor({ db, logger, persistOverrides })({ id: 'job-test', data: payload });
}

async function rowsFor(imei: string) {
  const [device] = await db.select().from(devices).where(eq(devices.imei, imei));
  const deviceReadings = device
    ? await db.select().from(readings).where(eq(readings.deviceId, device.id)).orderBy(asc(readings.timestamp))
    : [];
  const payloads = deviceReadings.length
    ? await db
        .select()
        .from(readingPayloads)
        .where(
          inArray(
            readingPayloads.readingId,
            deviceReadings.map((reading) => reading.id),
          ),
        )
    : [];
  return { device, readings: deviceReadings, payloads };
}

async function expectNoRows(payload: TivePayload) {
  expect(await rowsFor(payload.DeviceId)).toEqual({ device: undefined, readings: [], payloads: [] });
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
  await db.execute(sql`TRUNCATE reading_payloads, readings, devices RESTART IDENTITY`);
});

afterAll(async () => {
  await pool.end();
});

describe('worker processor with PostgreSQL', () => {
  it('keeps the event time, the time the webhook accepted the job and the time the row was written apart', async () => {
    const payload = uniquePayload();
    const acceptedAt = Date.now() - 5000;
    await createProcessor({ db, logger })({ id: 'job-times', data: payload, timestamp: acceptedAt });

    const { readings: stored } = await rowsFor(payload.DeviceId);
    const reading = stored[0]!;
    expect(reading.timestamp).toBe(payload.EntryTimeEpoch);
    expect(reading.receivedAt).toEqual(new Date(acceptedAt));
    expect(reading.createdAt.getTime()).toBeGreaterThanOrEqual(acceptedAt);
  });

  it('leaves received_at null when the job has no enqueue time', async () => {
    const payload = uniquePayload();
    await processPayload(payload);
    const { readings: stored } = await rowsFor(payload.DeviceId);
    expect(stored[0]!.receivedAt).toBeNull();
    expect(stored[0]!.createdAt).toBeInstanceOf(Date);
  });

  it('stores a full reading as a device and a reading with every value in its column, and its payloads', async () => {
    const payload = uniquePayload();
    const result = await processPayload(payload);

    const { device, readings: stored, payloads } = await rowsFor(payload.DeviceId);
    expect(stored).toHaveLength(1);
    const reading = stored[0]!;
    expect(result).toEqual({ status: 'stored', device_uuid: device!.uuid, reading_uuid: reading.uuid });
    expect(device!.uuid).toMatch(UUID_V7);
    expect(reading.uuid).toMatch(UUID_V7);
    expect(typeof device!.id).toBe('number');
    expect(reading.deviceId).toBe(device!.id);

    expect(device).toMatchObject({
      imei: payload.DeviceId,
      name: 'A571992',
      providerId: await providerIdOf(db, 'Tive'),
      type: 'Active',
      firstSeenAt: payload.EntryTimeEpoch,
      lastSeenAt: payload.EntryTimeEpoch,
    });
    expect(reading).toMatchObject({
      timestamp: payload.EntryTimeEpoch,
      accountId: 478,
      shipmentId: 'CL-13686/PHARMA-SHIP/COLD-LOGISTICS',
      temperature: 10.08,
      probeTemperature: 9.94,
      humidity: 38.7,
      lightLevel: 0,
      accelerometerX: -0.563,
      accelerometerY: -0.438,
      accelerometerZ: 0.688,
      accelerometerMagnitude: 0.99,
      latitude: 40.810562,
      longitude: -73.879285,
      locationAccuracy: 23,
      locationAccuracyCategory: 'High',
      locationSource: 'WiFi',
      fullAddress: '114 Hunts Point Market, Bronx, NY 10474, USA',
      batteryLevel: 65,
      cellularDbm: -100,
      wifiAccessPoints: 5,
      qualityFlags: [],
    });

    expect(payloads).toHaveLength(1);
    const expected = toPaxafe(payload);
    expect(payloads[0]).toEqual({
      readingId: reading.id,
      tivePayload: payload,
      paxafeSensor: expected.sensor,
      paxafeLocation: expected.location,
    });
    expect(validateSensor(payloads[0]!.paxafeSensor)).toBe(true);
    expect(validateLocation(payloads[0]!.paxafeLocation)).toBe(true);
  });

  it('reuses the device for a second reading from the same IMEI', async () => {
    const first = uniquePayload();
    const second = { ...first, EntryTimeEpoch: first.EntryTimeEpoch + 60_000 };
    const results = [await processPayload(first), await processPayload(second)];
    const { device, readings: stored } = await rowsFor(first.DeviceId);
    expect(stored).toHaveLength(2);
    expect(stored.every((reading) => reading.deviceId === device!.id)).toBe(true);
    expect(results.map((result) => result.status === 'stored' && result.device_uuid)).toEqual([device!.uuid, device!.uuid]);
    expect(device).toMatchObject({ firstSeenAt: first.EntryTimeEpoch, lastSeenAt: second.EntryTimeEpoch });
  });

  it('creates exactly one device for concurrent first readings from a new IMEI', async () => {
    const first = uniquePayload();
    const second = { ...first, EntryTimeEpoch: first.EntryTimeEpoch + 1 };
    await Promise.all([processPayload(first), processPayload(second)]);
    expect(await db.select().from(devices).where(eq(devices.imei, first.DeviceId))).toHaveLength(1);
    expect((await rowsFor(first.DeviceId)).readings).toHaveLength(2);
  });

  it('keeps the newer device details when an older reading arrives late, and lowers first_seen_at', async () => {
    const newer = uniquePayload({ DeviceName: 'NEWER' });
    const older = { ...newer, DeviceName: 'OLDER', EntryTimeEpoch: newer.EntryTimeEpoch - 3_600_000 };
    await processPayload(newer);
    const result = await processPayload(older);

    const { device, readings: stored } = await rowsFor(newer.DeviceId);
    expect(stored).toHaveLength(2);
    expect(device).toMatchObject({
      name: 'NEWER',
      firstSeenAt: older.EntryTimeEpoch,
      lastSeenAt: newer.EntryTimeEpoch,
    });
    expect(result).toMatchObject({ status: 'stored', device_uuid: device!.uuid });
  });

  it('completes a redelivery with different values as a quarantined conflict and keeps the first write', async () => {
    const [first, second] = duplicatePair();
    const { reading_uuid: readingUuid } = (await processPayload(first)) as { reading_uuid: string };
    const before = (await rowsFor(first.DeviceId)).device;
    await expect(processPayload({ ...second, DeviceName: 'RENAMED' })).resolves.toEqual({
      status: 'conflict',
      reading_uuid: readingUuid,
      quarantine_uuid: expect.any(String),
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ device_imei: first.DeviceId, timestamp: first.EntryTimeEpoch }),
      'conflicting reading quarantined',
    );
    const { device, readings: stored, payloads } = await rowsFor(first.DeviceId);
    expect(stored).toHaveLength(1);
    expect(payloads).toHaveLength(1);
    expect(stored[0]!.temperature).toBe(10.08);
    expect(payloads[0]!.tivePayload).toEqual(first);
    expect(device).toEqual(before);
  });

  it.each([
    ['probe temperature', { ProbeTemperature: { Celsius: 4, Fahrenheit: 39.2 } }],
    ['shipment', { ShipmentId: 'OTHER-SHIPMENT' }],
    ['account', { AccountId: 999 }],
  ])('treats a redelivery that differs only in %s as a conflict', async (_name, change) => {
    const payload = uniquePayload({ ProbeTemperature: { Celsius: 9.94, Fahrenheit: 49.892 } } as never);
    const { reading_uuid: readingUuid } = (await processPayload(payload)) as { reading_uuid: string };
    await expect(processPayload({ ...payload, ...change } as TivePayload)).resolves.toMatchObject({
      status: 'conflict',
      reading_uuid: readingUuid,
    });
  });

  it('completes an identical redelivery as a plain duplicate', async () => {
    const payload = uniquePayload();
    const { reading_uuid: readingUuid } = (await processPayload(payload)) as { reading_uuid: string };
    await expect(processPayload(structuredClone(payload))).resolves.toEqual({
      status: 'duplicate',
      reading_uuid: readingUuid,
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ device_imei: payload.DeviceId }),
      'duplicate reading skipped',
    );
  });

  it('stores null for every missing optional reading and keeps zeros', async () => {
    const payload: TivePayload = {
      DeviceId: uniquePayload().DeviceId,
      DeviceName: 'D456789',
      EntryTimeEpoch: uniquePayload().EntryTimeEpoch,
      Temperature: { Celsius: 0 },
      Location: { Latitude: 0, Longitude: 0 },
    };
    await processPayload(payload);
    const { readings: stored } = await rowsFor(payload.DeviceId);
    expect(stored[0]).toMatchObject({
      temperature: 0,
      humidity: null,
      lightLevel: null,
      accelerometerX: null,
      accelerometerY: null,
      accelerometerZ: null,
      accelerometerMagnitude: null,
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

  it('rounds fractional accuracy and battery readings to the PAXAFE integers', async () => {
    const base = uniquePayload();
    const payload = { ...base, Battery: { Percentage: 87.5 }, Location: { ...base.Location, Accuracy: { Meters: 0.4 } } };
    await processPayload(payload);
    const { readings: stored, payloads } = await rowsFor(payload.DeviceId);
    expect(stored[0]).toMatchObject({ locationAccuracy: 0, batteryLevel: 88 });
    expect(payloads[0]!.paxafeLocation).toMatchObject({ location_accuracy: 0, battery_level: 88 });
    expect(payloads[0]!.tivePayload).toEqual(payload);
  });

  it('stores a sentinel probe reading as null with its quality flag', async () => {
    const payload = uniquePayload({ ProbeTemperature: { Celsius: 327.67, Fahrenheit: 621.806 } });
    await processPayload(payload);
    const { readings: stored } = await rowsFor(payload.DeviceId);
    expect(stored[0]).toMatchObject({ probeTemperature: null, qualityFlags: ['probe_temperature_sentinel'] });
  });

  it('stores the largest Wi-Fi count the integer column holds', async () => {
    const base = uniquePayload();
    const payload = { ...base, Location: { ...base.Location, WifiAccessPointUsedCount: 2147483647 } };
    await processPayload(payload);
    expect((await rowsFor(payload.DeviceId)).readings[0]).toMatchObject({ wifiAccessPoints: 2147483647 });
  });

  it('fails unrecoverably on a Wi-Fi count beyond the integer column, before touching the database', async () => {
    const base = uniquePayload();
    const payload = { ...base, Location: { ...base.Location, WifiAccessPointUsedCount: 2147483648 } };
    await expect(processPayload(payload)).rejects.toThrow(new UnrecoverableError('paxafe_validation_failed'));
    await expectNoRows(payload);
  });

  it('fails unrecoverably on text PostgreSQL cannot store, before touching the database', async () => {
    const base = uniquePayload();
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
    expect((await rowsFor(payload.DeviceId)).device).toMatchObject({ name });
  });

  it('fails unrecoverably on a device name too long, before touching the database', async () => {
    const base = uniquePayload();
    for (const deviceName of [randomBytes(6000).toString('hex'), '𝄞'.repeat(256)]) {
      const payload = { ...base, DeviceName: deviceName };
      await expect(processPayload(payload)).rejects.toThrow(new UnrecoverableError('paxafe_validation_failed'));
      await expectNoRows(payload);
    }
  });

  it('refuses a device name over 255 characters in the table itself', async () => {
    await expect(
      db.insert(devices).values({
        imei: uniquePayload().DeviceId,
        name: 'A'.repeat(256),
        providerId: providerIdFor('Tive'),
        type: 'Active',
        firstSeenAt: 1,
        lastSeenAt: 1,
      }),
    ).rejects.toMatchObject({ cause: { constraint: 'ck_devices_name_length' } });
  });

  describe('real unique collisions', () => {
    async function storedReading() {
      const payload = uniquePayload();
      await processPayload(payload);
      const { device, readings: stored } = await rowsFor(payload.DeviceId);
      return { device: device!, reading: stored[0]! };
    }

    it('fails unrecoverably on a device uuid collision', async () => {
      const { device } = await storedReading();
      const payload = uniquePayload();
      await expectUnrecoverable(processPayload(payload, { deviceUuid: device.uuid }), 'uq_devices_uuid');
      await expectNoRows(payload);
    });

    it('fails unrecoverably on a reading uuid collision and rolls back the device', async () => {
      const { reading } = await storedReading();
      const payload = uniquePayload();
      await expectUnrecoverable(processPayload(payload, { readingUuid: reading.uuid }), 'uq_readings_uuid');
      await expectNoRows(payload);
    });
  });

  it('dead-letters a data error PostgreSQL would raise on every attempt instead of retrying it', async () => {
    const payload = uniquePayload();
    const error = await processPayload(payload, { readingUuid: 'not-a-uuid' }).catch((err: unknown) => err);
    expect(error).toEqual(new UnrecoverableError('persist_rejected'));
    await expectNoRows(payload);
  });

  it('rolls back the reading and the device when the payloads row fails, and dead-letters the body', async () => {
    const payload = { ...uniquePayload(), EntityName: 'A571\u0000992' } as TivePayload;
    const error = await processPayload(payload).catch((err: unknown) => err);
    expect(error).toEqual(new UnrecoverableError('persist_rejected'));
    await expectNoRows(payload);
    const [row] = await db
      .select()
      .from(quarantinedPayloads)
      .where(eq(quarantinedPayloads.deviceImei, payload.DeviceId));
    expect(row).toMatchObject({ stage: 'dead_letter', reason: 'persist_rejected: 22P05' });
  });

  it('fails unrecoverably when a DTO fails PAXAFE validation, before touching the database', async () => {
    const payload = uniquePayload({ Battery: { Percentage: 150 } });
    await expect(processPayload(payload)).rejects.toThrow(new UnrecoverableError('paxafe_validation_failed'));
    await expectNoRows(payload);
  });

  describe('PostGIS location', () => {
    it('stores the point at the reading longitude and latitude', async () => {
      const payload = uniquePayload();
      await processPayload(payload);
      const result = await db.execute<{ geojson: { type: string; coordinates: number[] } }>(
        sql`SELECT ST_AsGeoJSON(location)::jsonb AS geojson FROM readings`,
      );
      expect(result.rows[0]!.geojson).toEqual({ type: 'Point', coordinates: [-73.879285, 40.810562] });
    });

    it('returns exactly the readings within a radius', async () => {
      const center = { Latitude: 40.810562, Longitude: -73.879285 };
      const at = (Latitude: number, Longitude: number) => {
        const base = uniquePayload();
        return { ...base, Location: { ...base.Location, Latitude, Longitude } };
      };
      const near = [at(center.Latitude, center.Longitude), at(center.Latitude + 0.005, center.Longitude)];
      const far = at(center.Latitude + 0.02, center.Longitude);
      for (const payload of [...near, far]) await processPayload(payload);

      const result = await db.execute<{ imei: string }>(sql`
        SELECT d.imei FROM readings r JOIN devices d ON d.id = r.device_id
        WHERE ST_DWithin(r.location, ST_MakePoint(${center.Longitude}, ${center.Latitude})::geography, 1000)`);
      expect(result.rows.map((row) => row.imei).sort()).toEqual(near.map((payload) => payload.DeviceId).sort());
    });
  });
});
