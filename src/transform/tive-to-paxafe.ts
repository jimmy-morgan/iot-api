import type { NewLocationRow, NewSensorRow } from '../db/schema.js';
import type { LocationSource, PaxafeLocation, PaxafeSensor, TivePayload } from './types.js';

const LOCATION_SOURCES = new Map<string, LocationSource>([
  ['gps', 'GPS'],
  ['wifi', 'WiFi'],
  ['cell', 'Cellular'],
]);

export function normalizeLocationSource(raw: unknown): LocationSource | null {
  if (typeof raw !== 'string') return null;
  return LOCATION_SOURCES.get(raw.trim().toLowerCase()) ?? null;
}

export function toPaxafe(payload: TivePayload): { sensor: PaxafeSensor; location: PaxafeLocation } {
  const base = {
    device_id: payload.DeviceName,
    device_imei: payload.DeviceId,
    timestamp: payload.EntryTimeEpoch,
    provider: 'Tive',
    type: 'Active',
  } as const;
  const { Accelerometer: accelerometer, Location: location } = payload;

  return {
    sensor: {
      ...base,
      temperature: payload.Temperature?.Celsius ?? null,
      humidity: payload.Humidity?.Percentage ?? null,
      light_level: payload.Light?.Lux ?? null,
      accelerometer: accelerometer
        ? {
            x: accelerometer.X ?? null,
            y: accelerometer.Y ?? null,
            z: accelerometer.Z ?? null,
            magnitude: accelerometer.G ?? null,
          }
        : null,
    },
    location: {
      ...base,
      latitude: location.Latitude,
      longitude: location.Longitude,
      location_accuracy: location.Accuracy?.Meters ?? null,
      location_accuracy_category: null,
      location_source: normalizeLocationSource(location.LocationMethod),
      address: { full_address: location.FormattedAddress ?? null },
      battery_level: payload.Battery?.Percentage ?? null,
      cellular_dbm: payload.Cellular?.Dbm ?? null,
      wifi_access_points: location.WifiAccessPointUsedCount ?? null,
    },
  };
}

export function toSensorRow(sensor: PaxafeSensor): NewSensorRow {
  return {
    deviceId: sensor.device_id,
    deviceImei: sensor.device_imei,
    timestamp: sensor.timestamp,
    provider: sensor.provider,
    type: sensor.type,
    temperature: sensor.temperature,
    humidity: sensor.humidity,
    lightLevel: sensor.light_level,
    accelerometerX: sensor.accelerometer?.x ?? null,
    accelerometerY: sensor.accelerometer?.y ?? null,
    accelerometerZ: sensor.accelerometer?.z ?? null,
    accelerometerMagnitude: sensor.accelerometer?.magnitude ?? null,
  };
}

export function toLocationRow(location: PaxafeLocation): Omit<NewLocationRow, 'sensorId'> {
  return {
    deviceId: location.device_id,
    deviceImei: location.device_imei,
    timestamp: location.timestamp,
    provider: location.provider,
    type: location.type,
    latitude: location.latitude,
    longitude: location.longitude,
    locationAccuracy: location.location_accuracy,
    locationAccuracyCategory: location.location_accuracy_category,
    locationSource: location.location_source,
    fullAddress: location.address.full_address,
    batteryLevel: location.battery_level,
    cellularDbm: location.cellular_dbm,
    wifiAccessPoints: location.wifi_access_points,
  };
}
