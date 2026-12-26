import type { NewDevice, NewReading } from '../db/schema.js';
import type {
  AccuracyCategory,
  LocationSource,
  PaxafeAddress,
  PaxafeLocation,
  PaxafeSensor,
  QualityFlag,
  ReadingMetadata,
  TivePayload,
} from './types.js';

const LOCATION_SOURCES = new Map<string, LocationSource>([
  ['gps', 'GPS'],
  ['wifi', 'WiFi'],
  ['cell', 'Cellular'],
]);

/** Decimal places the PAXAFE schemas give for each field. */
export const PRECISION = {
  temperature: 2,
  humidity: 1,
  light_level: 1,
  accelerometer: 3,
  cellular_dbm: 2,
} as const;

// Tive reports a disconnected or failed sensor as an int16 extreme (32767, -32768) or that value / 100
// (327.67, -327.68). Anything outside what a cold-chain probe can physically read (liquid nitrogen is
// -196 °C) is treated the same way.
export const PLAUSIBLE_CELSIUS = { min: -200, max: 200 } as const;

// Upper bounds in meters: GPS and dense WiFi fixes land in High, sparse WiFi and cell triangulation in
// Medium, anything coarser in Low.
export const ACCURACY_CATEGORY_LIMITS: readonly [AccuracyCategory, number][] = [
  ['High', 100],
  ['Medium', 1000],
];

/** Moves the decimal point in a number's shortest decimal form, which multiplying by 10ⁿ in binary can't do exactly. */
function shift(value: number, places: number): number {
  const [mantissa, exponent = '0'] = String(value).split('e');
  return Number(`${mantissa}e${Number(exponent) + places}`);
}

/**
 * Rounds half away from zero on the number as written in decimal, so 10.075 becomes 10.08 (binary floating point
 * stores it as 10.07499…) and -0.5625 becomes -0.563 as in the PAXAFE example. Never returns -0.
 */
export function round(value: number, decimals: number): number {
  const rounded = Math.sign(value) * shift(Math.round(shift(Math.abs(value), decimals)), -decimals);
  return rounded === 0 ? 0 : rounded;
}

const roundOrNull = (value: number | null | undefined, decimals: number) =>
  typeof value === 'number' ? round(value, decimals) : null;

export function normalizeLocationSource(raw: unknown): LocationSource | null {
  if (typeof raw !== 'string') return null;
  return LOCATION_SOURCES.get(raw.trim().toLowerCase()) ?? null;
}

export function accuracyCategory(meters: number | null): AccuracyCategory | null {
  if (meters === null) return null;
  return ACCURACY_CATEGORY_LIMITS.find(([, limit]) => meters <= limit)?.[0] ?? 'Low';
}

const METERS_PER_MILE = 1609.344;

function accuracyMeters(accuracy: TivePayload['Location']['Accuracy']): number | null {
  if (typeof accuracy?.Meters === 'number') return Math.round(accuracy.Meters);
  if (typeof accuracy?.Kilometers === 'number') return Math.round(accuracy.Kilometers * 1000);
  if (typeof accuracy?.Miles === 'number') return Math.round(accuracy.Miles * METERS_PER_MILE);
  return null;
}

interface CelsiusResult {
  celsius: number | null;
  flags: QualityFlag[];
}

/**
 * Celsius from a Tive temperature object: Fahrenheit is converted only when Celsius is missing, and a
 * sentinel or physically impossible value becomes null with a flag instead of reaching the PAXAFE document.
 */
export function readCelsius(reading: TivePayload['Temperature'], field: 'temperature' | 'probe_temperature'): CelsiusResult {
  const flags: QualityFlag[] = [];
  let celsius: number | null = null;
  if (typeof reading?.Celsius === 'number') {
    celsius = reading.Celsius;
  } else if (typeof reading?.Fahrenheit === 'number') {
    celsius = ((reading.Fahrenheit - 32) * 5) / 9;
    flags.push(`${field}_from_fahrenheit`);
  }
  if (celsius !== null && (celsius < PLAUSIBLE_CELSIUS.min || celsius > PLAUSIBLE_CELSIUS.max)) {
    return { celsius: null, flags: [`${field}_sentinel`] };
  }
  return { celsius: roundOrNull(celsius, PRECISION.temperature), flags };
}

const US_STATE_AND_ZIP = /^([A-Z]{2})(?:\s+(\d{5}(?:-\d{4})?))?$/;

/**
 * Best-effort split of Tive's one-line address, read from the right: country, then "ST 12345" when it
 * looks like a US state and ZIP, then locality. `street` stays null as in the PAXAFE example: the leading
 * parts may be a street, a suite or a site name, and `full_address` always keeps the original text.
 */
export function parseAddress(formatted: string | null | undefined): PaxafeAddress | null {
  if (typeof formatted !== 'string' || formatted.trim() === '') return null;
  const address: PaxafeAddress = {
    street: null,
    locality: null,
    state: null,
    country: null,
    postal_code: null,
    full_address: formatted,
  };
  let parts = formatted
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length < 2) return address;

  // A bare two-letter last part is a country ("London, UK"); only one with a ZIP is a trailing US state.
  const last = US_STATE_AND_ZIP.exec(parts.at(-1)!);
  if (!last?.[2]) {
    address.country = parts.at(-1)!;
    parts = parts.slice(0, -1);
  }
  const stateAndZip = parts.length > 1 ? US_STATE_AND_ZIP.exec(parts.at(-1)!) : null;
  if (stateAndZip) {
    address.state = stateAndZip[1]!;
    address.postal_code = stateAndZip[2] ?? null;
    parts = parts.slice(0, -1);
  }
  address.locality = parts.at(-1) ?? null;
  return address;
}

export interface TransformResult {
  sensor: PaxafeSensor;
  location: PaxafeLocation;
  metadata: ReadingMetadata;
}

export function toPaxafe(payload: TivePayload): TransformResult {
  const base = {
    device_id: payload.DeviceName,
    device_imei: payload.DeviceId,
    timestamp: payload.EntryTimeEpoch,
    provider: 'Tive',
    type: 'Active',
  } as const;
  const { Accelerometer: accelerometer, Location: location } = payload;
  const temperature = readCelsius(payload.Temperature, 'temperature');
  const probe = readCelsius(payload.ProbeTemperature, 'probe_temperature');
  const meters = accuracyMeters(location.Accuracy);
  const battery = payload.Battery?.Percentage;

  return {
    sensor: {
      ...base,
      temperature: temperature.celsius,
      humidity: roundOrNull(payload.Humidity?.Percentage, PRECISION.humidity),
      light_level: roundOrNull(payload.Light?.Lux, PRECISION.light_level),
      accelerometer: accelerometer
        ? {
            x: roundOrNull(accelerometer.X, PRECISION.accelerometer),
            y: roundOrNull(accelerometer.Y, PRECISION.accelerometer),
            z: roundOrNull(accelerometer.Z, PRECISION.accelerometer),
            magnitude: roundOrNull(accelerometer.G, PRECISION.accelerometer),
          }
        : null,
      tilt: null,
      box_open: null,
    },
    location: {
      ...base,
      latitude: location.Latitude,
      longitude: location.Longitude,
      altitude: null,
      location_accuracy: meters,
      location_accuracy_category: accuracyCategory(meters),
      location_source: normalizeLocationSource(location.LocationMethod),
      address: parseAddress(location.FormattedAddress),
      battery_level: typeof battery === 'number' ? Math.round(battery) : null,
      cellular_dbm: roundOrNull(payload.Cellular?.Dbm, PRECISION.cellular_dbm),
      cellular_network_type: null,
      cellular_operator: null,
      wifi_access_points: location.WifiAccessPointUsedCount ?? null,
    },
    metadata: {
      probe_temperature: probe.celsius,
      account_id: payload.AccountId ?? null,
      shipment_id: payload.ShipmentId ?? payload.Shipment?.Id ?? null,
      quality_flags: [...temperature.flags, ...probe.flags],
    },
  };
}

export function toDeviceAndReading({ sensor, location, metadata }: TransformResult): {
  device: NewDevice;
  reading: Omit<NewReading, 'deviceId'>;
} {
  return {
    device: {
      imei: sensor.device_imei,
      name: sensor.device_id,
      provider: sensor.provider,
      type: sensor.type,
      firstSeenAt: sensor.timestamp,
      lastSeenAt: sensor.timestamp,
    },
    reading: {
      timestamp: sensor.timestamp,
      accountId: metadata.account_id,
      shipmentId: metadata.shipment_id,
      temperature: sensor.temperature,
      probeTemperature: metadata.probe_temperature,
      humidity: sensor.humidity,
      lightLevel: sensor.light_level,
      accelerometerX: sensor.accelerometer?.x ?? null,
      accelerometerY: sensor.accelerometer?.y ?? null,
      accelerometerZ: sensor.accelerometer?.z ?? null,
      accelerometerMagnitude: sensor.accelerometer?.magnitude ?? null,
      latitude: location.latitude,
      longitude: location.longitude,
      locationAccuracy: location.location_accuracy,
      locationAccuracyCategory: location.location_accuracy_category,
      locationSource: location.location_source,
      fullAddress: location.address?.full_address ?? null,
      batteryLevel: location.battery_level,
      cellularDbm: location.cellular_dbm,
      wifiAccessPoints: location.wifi_access_points,
      qualityFlags: metadata.quality_flags,
    },
  };
}
