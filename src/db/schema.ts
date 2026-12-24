import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  doublePrecision,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export const paxafeSensors = pgTable(
  'paxafe_sensors',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    uuid: uuid('uuid').notNull().default(sql`uuidv7()`),
    deviceId: text('device_id').notNull(),
    deviceImei: text('device_imei').notNull(),
    timestamp: bigint('timestamp', { mode: 'number' }).notNull(),
    provider: text('provider').notNull(),
    type: text('type').notNull(),
    temperature: doublePrecision('temperature'),
    humidity: doublePrecision('humidity'),
    lightLevel: doublePrecision('light_level'),
    accelerometerX: doublePrecision('accelerometer_x'),
    accelerometerY: doublePrecision('accelerometer_y'),
    accelerometerZ: doublePrecision('accelerometer_z'),
    accelerometerMagnitude: doublePrecision('accelerometer_magnitude'),
  },
  (t) => [
    unique('uq_paxafe_sensors_uuid').on(t.uuid),
    unique('uq_paxafe_sensors_imei_ts').on(t.deviceImei, t.timestamp),
    index('ix_paxafe_sensors_device_ts').on(t.deviceId, t.timestamp),
  ],
);

export const paxafeLocations = pgTable(
  'paxafe_locations',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    uuid: uuid('uuid').notNull().default(sql`uuidv7()`),
    sensorId: bigint('sensor_id', { mode: 'number' }).notNull(),
    deviceId: text('device_id').notNull(),
    deviceImei: text('device_imei').notNull(),
    timestamp: bigint('timestamp', { mode: 'number' }).notNull(),
    provider: text('provider').notNull(),
    type: text('type').notNull(),
    latitude: doublePrecision('latitude').notNull(),
    longitude: doublePrecision('longitude').notNull(),
    locationAccuracy: doublePrecision('location_accuracy'),
    locationAccuracyCategory: text('location_accuracy_category'),
    locationSource: text('location_source'),
    fullAddress: text('full_address'),
    batteryLevel: doublePrecision('battery_level'),
    cellularDbm: doublePrecision('cellular_dbm'),
    wifiAccessPoints: integer('wifi_access_points'),
  },
  (t) => [
    foreignKey({
      name: 'fk_paxafe_locations_sensor_id',
      columns: [t.sensorId],
      foreignColumns: [paxafeSensors.id],
    }),
    unique('uq_paxafe_locations_uuid').on(t.uuid),
    unique('uq_paxafe_locations_imei_ts').on(t.deviceImei, t.timestamp),
    unique('uq_paxafe_locations_sensor_id').on(t.sensorId),
    index('ix_paxafe_locations_device_ts').on(t.deviceId, t.timestamp),
  ],
);

export type NewSensorRow = typeof paxafeSensors.$inferInsert;
export type NewLocationRow = typeof paxafeLocations.$inferInsert;
