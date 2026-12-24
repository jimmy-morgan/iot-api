import type { Db } from '../db/client.js';
import { paxafeLocations, paxafeSensors, type NewLocationRow, type NewSensorRow } from '../db/schema.js';

export interface PersistRows {
  sensor: NewSensorRow;
  location: Omit<NewLocationRow, 'sensorId'>;
}

/** Test-only collision hooks; never read from job data. */
export interface PersistOverrides {
  sensorUuid?: string;
  locationUuid?: string;
  locationSensorId?: number;
}

export type PersistResult = { status: 'duplicate' } | { status: 'stored'; sensor_uuid: string; location_uuid: string };

export function persistReading(db: Db, rows: PersistRows, overrides: PersistOverrides = {}): Promise<PersistResult> {
  return db.transaction(async (tx) => {
    const [sensor] = await tx
      .insert(paxafeSensors)
      .values({ ...rows.sensor, uuid: overrides.sensorUuid })
      .onConflictDoNothing({ target: [paxafeSensors.deviceImei, paxafeSensors.timestamp] })
      .returning({ id: paxafeSensors.id, uuid: paxafeSensors.uuid });
    if (!sensor) return { status: 'duplicate' } as const;

    const [location] = await tx
      .insert(paxafeLocations)
      .values({ ...rows.location, sensorId: overrides.locationSensorId ?? sensor.id, uuid: overrides.locationUuid })
      .returning({ uuid: paxafeLocations.uuid });
    return { status: 'stored', sensor_uuid: sensor.uuid, location_uuid: location!.uuid } as const;
  });
}
