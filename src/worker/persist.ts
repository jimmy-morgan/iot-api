import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client.js';
import { devices, readingPayloads, readings, type NewDevice, type NewReading } from '../db/schema.js';
import type { PaxafeLocation, PaxafeSensor, TivePayload } from '../transform/types.js';

export interface PersistInput {
  device: NewDevice;
  reading: Omit<NewReading, 'deviceId'>;
  payloads: { tivePayload: TivePayload; paxafeSensor: PaxafeSensor; paxafeLocation: PaxafeLocation };
}

/** Test-only collision hooks; never read from job data. */
export interface PersistOverrides {
  deviceUuid?: string;
  readingUuid?: string;
}

export type PersistResult =
  | { status: 'duplicate' }
  | { status: 'stored'; device_uuid: string; reading_uuid: string };

// Strictly newer, so a duplicate or late delivery never overwrites the device's details.
const fromNewerReading = (column: AnyPgColumn) =>
  sql`CASE WHEN excluded.last_seen_at > ${devices.lastSeenAt} THEN excluded.${sql.identifier(column.name)} ELSE ${column} END`;

export function persistReading(db: Db, input: PersistInput, overrides: PersistOverrides = {}): Promise<PersistResult> {
  return db.transaction(async (tx) => {
    // No WHERE on DO UPDATE, so RETURNING yields the device for out-of-order and duplicate readings too.
    const [device] = await tx
      .insert(devices)
      .values({ ...input.device, uuid: overrides.deviceUuid })
      .onConflictDoUpdate({
        target: devices.imei,
        set: {
          name: fromNewerReading(devices.name),
          provider: fromNewerReading(devices.provider),
          type: fromNewerReading(devices.type),
          lastSeenAt: fromNewerReading(devices.lastSeenAt),
          firstSeenAt: sql`LEAST(${devices.firstSeenAt}, excluded.first_seen_at)`,
        },
      })
      .returning({ id: devices.id, uuid: devices.uuid });

    const [reading] = await tx
      .insert(readings)
      .values({ ...input.reading, deviceId: device!.id, uuid: overrides.readingUuid })
      .onConflictDoNothing({ target: [readings.deviceId, readings.timestamp] })
      .returning({ id: readings.id, uuid: readings.uuid });
    if (!reading) return { status: 'duplicate' } as const;

    await tx.insert(readingPayloads).values({ readingId: reading.id, ...input.payloads });
    return { status: 'stored', device_uuid: device!.uuid, reading_uuid: reading.uuid } as const;
  });
}
