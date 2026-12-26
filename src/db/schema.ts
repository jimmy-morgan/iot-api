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
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { PaxafeLocation, PaxafeSensor, TivePayload } from '../transform/types.js';

// Drizzle has no geography type; the column is generated, so it is only ever read.
const geography = customType<{ data: unknown; driverData: string }>({
  dataType: () => 'geography(Point, 4326)',
});

// The PAXAFE schemas' provider enum, seeded by migration 0003. A new provider is a row, not a schema change.
export const PROVIDER_NAMES = ['Paxafe', 'Tive', 'TagnTrac', 'Others', 'Elpro', 'kn', 'peli', 'tempmate'] as const;

export const providers = pgTable(
  'providers',
  {
    id: smallint('id').primaryKey().generatedAlwaysAsIdentity(),
    name: text('name').notNull(),
  },
  (t) => [unique('uq_providers_name').on(t.name)],
);

/** `provider_id` for a provider name, as a subquery; an unknown name yields null and fails the NOT NULL. */
export const providerIdFor = (name: string) =>
  sql<number>`(SELECT ${providers.id} FROM ${providers} WHERE ${providers.name} = ${name})`;

// The PAXAFE schemas' device type enum; text plus CHECK, like the readings' value checks.
export const DEVICE_TYPES = ['Passive', 'Active', 'ELD', 'AIS', 'ADS'] as const;

export const devices = pgTable(
  'devices',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    uuid: uuid('uuid').notNull().default(sql`uuidv7()`),
    imei: text('imei').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    providerId: smallint('provider_id').notNull(),
    firstSeenAt: bigint('first_seen_at', { mode: 'number' }).notNull(),
    lastSeenAt: bigint('last_seen_at', { mode: 'number' }).notNull(),
  },
  (t) => [
    unique('uq_devices_uuid').on(t.uuid),
    unique('uq_devices_imei').on(t.imei),
    foreignKey({ name: 'fk_devices_provider_id', columns: [t.providerId], foreignColumns: [providers.id] }),
    index('ix_devices_provider_id').on(t.providerId),
    check('ck_devices_name_length', sql`char_length(${t.name}) <= 255`),
    check('ck_devices_type', sql`${t.type} IN ('Passive', 'Active', 'ELD', 'AIS', 'ADS')`),
  ],
);

export const readings = pgTable(
  'readings',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    uuid: uuid('uuid').notNull().default(sql`uuidv7()`),
    deviceId: bigint('device_id', { mode: 'number' }).notNull(),
    timestamp: bigint('timestamp', { mode: 'number' }).notNull(),
    accountId: bigint('account_id', { mode: 'number' }),
    shipmentId: text('shipment_id'),
    temperature: doublePrecision('temperature'),
    probeTemperature: doublePrecision('probe_temperature'),
    humidity: doublePrecision('humidity'),
    lightLevel: doublePrecision('light_level'),
    accelerometerX: doublePrecision('accelerometer_x'),
    accelerometerY: doublePrecision('accelerometer_y'),
    accelerometerZ: doublePrecision('accelerometer_z'),
    accelerometerMagnitude: doublePrecision('accelerometer_magnitude'),
    latitude: doublePrecision('latitude'),
    longitude: doublePrecision('longitude'),
    locationAccuracy: integer('location_accuracy'),
    locationAccuracyCategory: text('location_accuracy_category'),
    locationSource: text('location_source'),
    fullAddress: text('full_address'),
    batteryLevel: integer('battery_level'),
    cellularDbm: doublePrecision('cellular_dbm'),
    wifiAccessPoints: integer('wifi_access_points'),
    qualityFlags: text('quality_flags').array().notNull().default(sql`'{}'::text[]`),
    // `timestamp` is when the tracker recorded the reading; these are when the webhook accepted it (the job's
    // enqueue time, null for readings stored before migration 0004) and when the row was written.
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    location: geography('location').generatedAlwaysAs(
      sql`ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography`,
    ),
  },
  (t) => [
    foreignKey({ name: 'fk_readings_device_id', columns: [t.deviceId], foreignColumns: [devices.id] }),
    unique('uq_readings_uuid').on(t.uuid),
    unique('uq_readings_device_ts').on(t.deviceId, t.timestamp),
    index('ix_readings_location').using('gist', t.location),
    index('ix_readings_shipment_ts').on(t.shipmentId, t.timestamp).where(sql`${t.shipmentId} IS NOT NULL`),
    index('ix_readings_account_ts').on(t.accountId, t.timestamp).where(sql`${t.accountId} IS NOT NULL`),
    // text plus CHECK rather than enum types: a value added later is one constraint swap, not ALTER TYPE.
    check('ck_readings_location_source', sql`${t.locationSource} IN ('GPS', 'WiFi', 'Cellular')`),
    check('ck_readings_location_accuracy_category', sql`${t.locationAccuracyCategory} IN ('High', 'Medium', 'Low')`),
    check('ck_readings_battery_level', sql`${t.batteryLevel} BETWEEN 0 AND 100`),
  ],
);

export const readingPayloads = pgTable(
  'reading_payloads',
  {
    readingId: bigint('reading_id', { mode: 'number' }).primaryKey(),
    tivePayload: jsonb('tive_payload').$type<TivePayload>().notNull(),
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

export const QUARANTINE_STAGES = ['validation', 'transform', 'conflict', 'dead_letter'] as const;
export type QuarantineStage = (typeof QUARANTINE_STAGES)[number];

// One row per distinct rejected body and stage; a repeat delivery bumps receive_count instead of adding a row.
export const quarantinedPayloads = pgTable(
  'quarantined_payloads',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    uuid: uuid('uuid').notNull().default(sql`uuidv7()`),
    stage: text('stage').$type<QuarantineStage>().notNull(),
    bodySha256: text('body_sha256').notNull(),
    reason: text('reason').notNull(),
    deviceImei: text('device_imei'),
    entryTimeEpoch: bigint('entry_time_epoch', { mode: 'number' }),
    body: jsonb('body').notNull(),
    // Set when the body had to be changed to be stored (NUL or lone surrogates replaced, deep nesting dropped).
    bodyAltered: text('body_altered').$type<'sanitized' | 'truncated'>(),
    receiveCount: integer('receive_count').notNull().default(1),
    firstReceivedAt: timestamp('first_received_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    lastReceivedAt: timestamp('last_received_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    replayedAt: timestamp('replayed_at', { withTimezone: true, mode: 'date' }),
    replayJobId: text('replay_job_id'),
  },
  (t) => [
    unique('uq_quarantined_payloads_uuid').on(t.uuid),
    unique('uq_quarantined_payloads_stage_body').on(t.stage, t.bodySha256),
    index('ix_quarantined_payloads_last_received').on(t.lastReceivedAt.desc()),
    check('ck_quarantined_payloads_stage', sql`${t.stage} IN ('validation', 'transform', 'conflict', 'dead_letter')`),
    check('ck_quarantined_payloads_body_altered', sql`${t.bodyAltered} IN ('sanitized', 'truncated')`),
  ],
);

/** A device as the transform describes it: the provider by its code, resolved to `provider_id` on insert. */
export type NewDevice = Omit<typeof devices.$inferInsert, 'providerId'> & { provider: string };
export type NewReading = typeof readings.$inferInsert;
export type NewReadingPayloads = typeof readingPayloads.$inferInsert;
