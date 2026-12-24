import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { PaxafeLocation, PaxafeSensor, TivePayload } from '../transform/types.js';

// Drizzle has no geography type; the column is generated, so it is only ever read.
const geography = customType<{ data: unknown; driverData: string }>({
  dataType: () => 'geography(Point, 4326)',
});

export const devices = pgTable(
  'devices',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    uuid: uuid('uuid').notNull().default(sql`uuidv7()`),
    imei: text('imei').notNull(),
    name: text('name').notNull(),
    provider: text('provider').notNull(),
    type: text('type').notNull(),
    firstSeenAt: bigint('first_seen_at', { mode: 'number' }).notNull(),
    lastSeenAt: bigint('last_seen_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    unique('uq_devices_uuid').on(t.uuid),
    unique('uq_devices_imei').on(t.imei),
    check('ck_devices_name_length', sql`char_length(${t.name}) <= 255`),
  ],
);

export const readings = pgTable(
  'readings',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    uuid: uuid('uuid').notNull().default(sql`uuidv7()`),
    deviceId: bigint('device_id', { mode: 'number' }).notNull(),
    timestamp: bigint('timestamp', { mode: 'number' }).notNull(),
    temperature: doublePrecision('temperature'),
    humidity: doublePrecision('humidity'),
    lightLevel: doublePrecision('light_level'),
    accelerometerX: doublePrecision('accelerometer_x'),
    accelerometerY: doublePrecision('accelerometer_y'),
    accelerometerZ: doublePrecision('accelerometer_z'),
    accelerometerMagnitude: doublePrecision('accelerometer_magnitude'),
    latitude: doublePrecision('latitude'),
    longitude: doublePrecision('longitude'),
    locationAccuracy: doublePrecision('location_accuracy'),
    locationAccuracyCategory: text('location_accuracy_category'),
    locationSource: text('location_source'),
    fullAddress: text('full_address'),
    batteryLevel: doublePrecision('battery_level'),
    cellularDbm: doublePrecision('cellular_dbm'),
    wifiAccessPoints: integer('wifi_access_points'),
    location: geography('location').generatedAlwaysAs(
      sql`ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography`,
    ),
  },
  (t) => [
    foreignKey({ name: 'fk_readings_device_id', columns: [t.deviceId], foreignColumns: [devices.id] }),
    unique('uq_readings_uuid').on(t.uuid),
    unique('uq_readings_device_ts').on(t.deviceId, t.timestamp),
    index('ix_readings_location').using('gist', t.location),
  ],
);

export const readingPayloads = pgTable(
  'reading_payloads',
  {
    readingId: bigint('reading_id', { mode: 'number' }).primaryKey(),
    tivePayload: jsonb('tive_payload').$type<TivePayload>(),
    paxafeSensor: jsonb('paxafe_sensor').$type<PaxafeSensor>().notNull(),
    paxafeLocation: jsonb('paxafe_location').$type<PaxafeLocation>().notNull(),
  },
  (t) => [
    foreignKey({
      name: 'fk_reading_payloads_reading_id',
      columns: [t.readingId],
      foreignColumns: [readings.id],
    }).onDelete('cascade'),
  ],
);

export type NewDevice = typeof devices.$inferInsert;
export type NewReading = typeof readings.$inferInsert;
export type NewReadingPayloads = typeof readingPayloads.$inferInsert;
