import { and, eq, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Db, Transaction } from '../db/client.js';
import { recordQuarantine } from '../db/quarantine.js';
import { devices, providerIdFor, readingPayloads, readings, type NewDevice, type NewReading } from '../db/schema.js';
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
  | { status: 'duplicate'; reading_uuid: string | null }
  | { status: 'conflict'; reading_uuid: string; quarantine_uuid: string }
  | { status: 'stored'; device_uuid: string; reading_uuid: string };

// Strictly newer, so a duplicate or late delivery never overwrites the device's details.
const fromNewerReading = (column: AnyPgColumn) =>
  sql`CASE WHEN excluded.last_seen_at > ${devices.lastSeenAt} THEN excluded.${sql.identifier(column.name)} ELSE ${column} END`;

// First write wins. A redelivery that maps to the same PAXAFE documents and the same stored metadata (probe
// temperature, account, shipment, quality flags) is a plain duplicate; anything else is a different reading
// claiming the same device and time, which is kept for review.
async function resolveExisting(
  tx: Transaction,
  deviceId: number,
  input: PersistInput,
): Promise<Exclude<PersistResult, { status: 'stored' }>> {
  const [existing] = await tx
    .select({
      uuid: readings.uuid,
      same: sql<boolean | null>`${readingPayloads.paxafeSensor} = ${JSON.stringify(input.payloads.paxafeSensor)}::jsonb
        AND ${readingPayloads.paxafeLocation} = ${JSON.stringify(input.payloads.paxafeLocation)}::jsonb
        AND ${readings.probeTemperature} IS NOT DISTINCT FROM ${input.reading.probeTemperature ?? null}::double precision
        AND ${readings.accountId} IS NOT DISTINCT FROM ${input.reading.accountId ?? null}::bigint
        AND ${readings.shipmentId} IS NOT DISTINCT FROM ${input.reading.shipmentId ?? null}::text
        AND to_jsonb(${readings.qualityFlags}) = ${JSON.stringify(input.reading.qualityFlags ?? [])}::jsonb`,
    })
    .from(readings)
    .leftJoin(readingPayloads, eq(readingPayloads.readingId, readings.id))
    .where(and(eq(readings.deviceId, deviceId), eq(readings.timestamp, input.reading.timestamp)));
  if (!existing || existing.same !== false) return { status: 'duplicate', reading_uuid: existing?.uuid ?? null };

  const quarantineUuid = await recordQuarantine(tx, {
    stage: 'conflict',
    reason: `conflicts_with_reading:${existing.uuid}`,
    body: input.payloads.tivePayload,
  });
  return { status: 'conflict', reading_uuid: existing.uuid, quarantine_uuid: quarantineUuid };
}

export function persistReading(db: Db, input: PersistInput, overrides: PersistOverrides = {}): Promise<PersistResult> {
  return db.transaction(async (tx) => {
    const { provider, ...device } = input.device;
    // The PAXAFE validation before this only lets through the providers migration 0003 seeds.
    const providerId = providerIdFor(provider);
    // No WHERE on DO UPDATE, so RETURNING yields the device for out-of-order and duplicate readings too.
    const [stored] = await tx
      .insert(devices)
      .values({ ...device, providerId, uuid: overrides.deviceUuid })
      .onConflictDoUpdate({
        target: devices.imei,
        set: {
          name: fromNewerReading(devices.name),
          providerId: fromNewerReading(devices.providerId),
          type: fromNewerReading(devices.type),
          lastSeenAt: fromNewerReading(devices.lastSeenAt),
          firstSeenAt: sql`LEAST(${devices.firstSeenAt}, excluded.first_seen_at)`,
        },
      })
      .returning({ id: devices.id, uuid: devices.uuid });

    const [reading] = await tx
      .insert(readings)
      .values({ ...input.reading, deviceId: stored!.id, uuid: overrides.readingUuid })
      .onConflictDoNothing({ target: [readings.deviceId, readings.timestamp] })
      .returning({ id: readings.id, uuid: readings.uuid });
    if (!reading) return resolveExisting(tx, stored!.id, input);

    await tx.insert(readingPayloads).values({ readingId: reading.id, ...input.payloads });
    return { status: 'stored', device_uuid: stored!.uuid, reading_uuid: reading.uuid } as const;
  });
}
