import { desc, eq, sql, type SQL } from 'drizzle-orm';
import type { Db } from './client.js';
import { query } from './query.js';
import { devices, providers, readingPayloads, readings } from './schema.js';

const readingFields = {
  uuid: readings.uuid,
  timestamp: readings.timestamp,
  account_id: readings.accountId,
  shipment_id: readings.shipmentId,
  temperature: readings.temperature,
  probe_temperature: readings.probeTemperature,
  humidity: readings.humidity,
  light_level: readings.lightLevel,
  accelerometer_x: readings.accelerometerX,
  accelerometer_y: readings.accelerometerY,
  accelerometer_z: readings.accelerometerZ,
  accelerometer_magnitude: readings.accelerometerMagnitude,
  latitude: readings.latitude,
  longitude: readings.longitude,
  location_accuracy: readings.locationAccuracy,
  location_accuracy_category: readings.locationAccuracyCategory,
  location_source: readings.locationSource,
  full_address: readings.fullAddress,
  battery_level: readings.batteryLevel,
  cellular_dbm: readings.cellularDbm,
  wifi_access_points: readings.wifiAccessPoints,
  quality_flags: readings.qualityFlags,
  received_at: readings.receivedAt,
  created_at: readings.createdAt,
  location: sql<{ type: 'Point'; coordinates: [number, number] } | null>`ST_AsGeoJSON(${readings.location})::jsonb`,
  device: {
    uuid: devices.uuid,
    imei: devices.imei,
    name: devices.name,
    provider: providers.name,
    type: devices.type,
    first_seen_at: devices.firstSeenAt,
    last_seen_at: devices.lastSeenAt,
  },
  payloads: {
    paxafe_sensor: readingPayloads.paxafeSensor,
    paxafe_location: readingPayloads.paxafeLocation,
  },
};

// The raw Tive body can be up to the 1 MB request limit, so only the one-reading route returns it; the PAXAFE
// documents are small and schema-bounded, so lists keep them.
const readingFieldsWithTive = {
  ...readingFields,
  payloads: { tive_payload: readingPayloads.tivePayload, ...readingFields.payloads },
};


function selectReadings(db: Db, where: SQL | undefined, orderBy: SQL, limit: number) {
  return db
    .select(readingFieldsWithTive)
    .from(readings)
    .innerJoin(devices, eq(devices.id, readings.deviceId))
    .innerJoin(providers, eq(providers.id, devices.providerId))
    .leftJoin(readingPayloads, eq(readingPayloads.readingId, readings.id))
    .where(where)
    .orderBy(orderBy)
    .limit(limit);
}

export type ReadingView = Awaited<ReturnType<typeof selectReadings>>[number];
export type ReadingSummary = Omit<ReadingView, 'payloads'> & {
  payloads: Omit<ReadingView['payloads'], 'tive_payload'> | null;
};

function selectSummaries(db: Db, where: SQL | undefined, orderBy: SQL, limit: number) {
  return db
    .select(readingFields)
    .from(readings)
    .innerJoin(devices, eq(devices.id, readings.deviceId))
    .innerJoin(providers, eq(providers.id, devices.providerId))
    .leftJoin(readingPayloads, eq(readingPayloads.readingId, readings.id))
    .where(where)
    .orderBy(orderBy)
    .limit(limit);
}

/** The most recently stored readings first. */
export function findReadings(db: Db, { limit }: { limit: number }): Promise<ReadingSummary[]> {
  return query(() => selectSummaries(db, undefined, desc(readings.id), limit));
}

export async function findReadingByUuid(db: Db, uuid: string): Promise<ReadingView | undefined> {
  const [reading] = await query(() => selectReadings(db, eq(readings.uuid, uuid), desc(readings.id), 1));
  return reading;
}

export async function findDeviceByImei(db: Db, imei: string): Promise<{ id: number } | undefined> {
  const [device] = await query(() => db.select({ id: devices.id }).from(devices).where(eq(devices.imei, imei)));
  return device;
}

/** One device's readings, newest timestamp first. */
export function findDeviceReadings(db: Db, deviceId: number, limit: number): Promise<ReadingSummary[]> {
  return query(() => selectSummaries(db, eq(readings.deviceId, deviceId), desc(readings.timestamp), limit));
}

/** One shipment's readings across devices, newest timestamp first. */
export function findShipmentReadings(db: Db, shipmentId: string, limit: number): Promise<ReadingSummary[]> {
  return query(() => selectSummaries(db, eq(readings.shipmentId, shipmentId), desc(readings.timestamp), limit));
}
