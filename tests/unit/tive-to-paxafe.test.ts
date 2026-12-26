import { describe, expect, it } from 'vitest';
import {
  accuracyCategory,
  normalizeLocationSource,
  parseAddress,
  readCelsius,
  round,
  toDeviceAndReading,
  toPaxafe,
} from '../../src/transform/tive-to-paxafe.js';
import type { TivePayload } from '../../src/transform/types.js';
import { validateLocation, validateSensor } from '../../src/validation/paxafe.js';
import { loadSchema } from '../../src/validation/ajv.js';
import { sample } from '../fixtures/sample-expectations.js';

const minimal: TivePayload = {
  DeviceId: '866088073468442',
  DeviceName: 'D456789',
  EntryTimeEpoch: 1739474846000,
  Location: { Latitude: 35.6762, Longitude: 139.6503 },
};

describe('toPaxafe', () => {
  it('turns the Tive schema example into the PAXAFE schema examples', () => {
    const tiveExample = loadSchema('tive-incoming-schema.json').examples[0] as TivePayload;
    const [sensorExample] = loadSchema('px-sensor-schema.json').examples;
    const [locationExample] = loadSchema('px-location-schema.json').examples;
    const { sensor, location } = toPaxafe(tiveExample);

    expect(sensor).toEqual(sensorExample);
    expect(location).toEqual(locationExample);
  });

  it('maps a full sample to rounded, complete sensor and location documents', () => {
    expect(toPaxafe(sample('Standard Temperature Shipment'))).toEqual({
      sensor: {
        device_id: 'A571992',
        device_imei: '863257063350583',
        timestamp: 1739215646000,
        provider: 'Tive',
        type: 'Active',
        temperature: 10.08,
        humidity: 38.7,
        light_level: 0,
        accelerometer: { x: -0.563, y: -0.438, z: 0.688, magnitude: 0.99 },
        tilt: null,
        box_open: null,
      },
      location: {
        device_id: 'A571992',
        device_imei: '863257063350583',
        timestamp: 1739215646000,
        provider: 'Tive',
        type: 'Active',
        latitude: 40.810562,
        longitude: -73.879285,
        altitude: null,
        location_accuracy: 23,
        location_accuracy_category: 'High',
        location_source: 'WiFi',
        address: {
          street: null,
          locality: 'Bronx',
          state: 'NY',
          country: 'USA',
          postal_code: '10474',
          full_address: '114 Hunts Point Market, Bronx, NY 10474, USA',
        },
        battery_level: 65,
        cellular_dbm: -100,
        cellular_network_type: null,
        cellular_operator: null,
        wifi_access_points: 5,
      },
      metadata: {
        probe_temperature: 9.94,
        account_id: 478,
        shipment_id: 'CL-13686/PHARMA-SHIP/COLD-LOGISTICS',
        quality_flags: [],
      },
    });
  });

  it('produces documents that pass the PAXAFE schemas unmodified', () => {
    for (const name of ['Standard Temperature Shipment', 'Cellular Location Only', 'Minimal Data Payload']) {
      const { sensor, location } = toPaxafe(sample(name));
      expect(validateSensor(sensor), name).toBe(true);
      expect(validateLocation(location), name).toBe(true);
    }
  });

  it('maps every missing optional field to null', () => {
    const { sensor, location, metadata } = toPaxafe(minimal);
    expect(sensor).toMatchObject({ temperature: null, humidity: null, light_level: null, accelerometer: null });
    expect(location).toMatchObject({
      location_accuracy: null,
      location_accuracy_category: null,
      location_source: null,
      address: null,
      battery_level: null,
      cellular_dbm: null,
      wifi_access_points: null,
    });
    expect(metadata).toEqual({ probe_temperature: null, account_id: null, shipment_id: null, quality_flags: [] });
  });

  it('maps null nested objects and null readings to null', () => {
    const { sensor, location } = toPaxafe({
      ...minimal,
      Temperature: { Celsius: null },
      Humidity: null,
      Accelerometer: { G: null, X: 0.1 },
      Battery: null,
      Location: { ...minimal.Location, Accuracy: null, LocationMethod: null, FormattedAddress: null },
    });
    expect(sensor.temperature).toBeNull();
    expect(sensor.humidity).toBeNull();
    expect(sensor.accelerometer).toEqual({ x: 0.1, y: null, z: null, magnitude: null });
    expect(location.location_accuracy).toBeNull();
    expect(location.battery_level).toBeNull();
    expect(location.address).toBeNull();
  });

  it('preserves zero readings', () => {
    const { sensor, location } = toPaxafe({
      ...minimal,
      Temperature: { Celsius: 0.0 },
      Humidity: { Percentage: 0 },
      Light: { Lux: 0 },
      Accelerometer: { G: 0, X: 0, Y: 0, Z: 0 },
      Battery: { Percentage: 0 },
      Location: { Latitude: 0, Longitude: 0, Accuracy: { Meters: 0 }, WifiAccessPointUsedCount: 0 },
    });
    expect(sensor).toMatchObject({ temperature: 0, humidity: 0, light_level: 0 });
    expect(sensor.accelerometer).toEqual({ x: 0, y: 0, z: 0, magnitude: 0 });
    expect(location).toMatchObject({
      latitude: 0,
      longitude: 0,
      location_accuracy: 0,
      location_accuracy_category: 'High',
      battery_level: 0,
      wifi_access_points: 0,
    });
  });

  it('keeps the constants and the millisecond timestamp', () => {
    const { sensor, location } = toPaxafe(sample('Cellular Location Only'));
    for (const dto of [sensor, location]) {
      expect(dto).toMatchObject({ provider: 'Tive', type: 'Active', timestamp: 1739388446000 });
    }
    expect(location.location_accuracy_category).toBe('Medium');
  });

  it('rounds fractional accuracy and battery to the PAXAFE integers', () => {
    const { location } = toPaxafe({
      ...minimal,
      Battery: { Percentage: 87.5 },
      Location: { ...minimal.Location, Accuracy: { Meters: 0.4 } },
    });
    expect(location.location_accuracy).toBe(0);
    expect(location.battery_level).toBe(88);
  });

  it('falls back to Accuracy.Kilometers when Meters is missing', () => {
    const { location } = toPaxafe({ ...minimal, Location: { ...minimal.Location, Accuracy: { Kilometers: 1.5 } } });
    expect(location).toMatchObject({ location_accuracy: 1500, location_accuracy_category: 'Low' });
  });

  it('falls back to Accuracy.Miles after Kilometers', () => {
    const miles = (Accuracy: object) => toPaxafe({ ...minimal, Location: { ...minimal.Location, Accuracy } }).location;
    expect(miles({ Miles: 1 })).toMatchObject({ location_accuracy: 1609, location_accuracy_category: 'Low' });
    expect(miles({ Miles: 0.05 })).toMatchObject({ location_accuracy: 80, location_accuracy_category: 'High' });
    expect(miles({ Kilometers: 2, Miles: 1 }).location_accuracy).toBe(2000);
  });

  it('nulls and flags the sentinel probe readings in the samples', () => {
    expect(toPaxafe(sample('Vaccine Shipment Checkpoint')).metadata).toMatchObject({
      probe_temperature: null,
      quality_flags: ['probe_temperature_sentinel'],
    });
    expect(toPaxafe(sample('Cellular Location Only')).metadata).toMatchObject({
      probe_temperature: null,
      quality_flags: ['probe_temperature_sentinel'],
    });
  });

  it('nulls and flags a sentinel primary temperature without touching the rest', () => {
    const { sensor, metadata } = toPaxafe({ ...minimal, Temperature: { Celsius: -32768 }, Humidity: { Percentage: 40 } });
    expect(sensor.temperature).toBeNull();
    expect(sensor.humidity).toBe(40);
    expect(metadata.quality_flags).toEqual(['temperature_sentinel']);
  });

  it('converts Fahrenheit when Celsius is missing and flags it', () => {
    const { sensor, metadata } = toPaxafe({ ...minimal, Temperature: { Celsius: null, Fahrenheit: 41 } });
    expect(sensor.temperature).toBe(5);
    expect(metadata.quality_flags).toEqual(['temperature_from_fahrenheit']);
  });

  it('takes the shipment from Shipment.Id when ShipmentId is missing', () => {
    expect(toPaxafe({ ...minimal, Shipment: { Id: 'S-1' } }).metadata.shipment_id).toBe('S-1');
    expect(toPaxafe({ ...minimal, ShipmentId: 'S-2', Shipment: { Id: 'S-1' } }).metadata.shipment_id).toBe('S-2');
  });
});

describe('round', () => {
  it.each([
    [10.078125, 2, 10.08],
    [-0.5625, 3, -0.563],
    [0.4375, 3, 0.438],
    [0.9901862198596787, 3, 0.99],
    [38.70000076293945, 1, 38.7],
    [1.005, 2, 1.01],
    [-0.0001, 2, 0],
    [-100, 2, -100],
    [10.075, 2, 10.08],
    [-10.075, 2, -10.08],
    [2.675, 2, 2.68],
    [123456.785, 2, 123456.79],
    [1e-7, 3, 0],
  ])('rounds %d to %d places as %d', (value, decimals, expected) => {
    expect(Object.is(round(value, decimals), expected)).toBe(true);
  });
});

describe('readCelsius', () => {
  it.each([
    [{ Celsius: 327.67 }, null, ['probe_temperature_sentinel']],
    [{ Celsius: -32768 }, null, ['probe_temperature_sentinel']],
    [{ Celsius: -196 }, -196, []],
    [{ Celsius: 200 }, 200, []],
    [{ Celsius: null, Fahrenheit: 621.806 }, null, ['probe_temperature_sentinel']],
    [{ Celsius: null, Fahrenheit: null }, null, []],
    [null, null, []],
  ])('reads %j as %j with flags %j', (reading, celsius, flags) => {
    expect(readCelsius(reading, 'probe_temperature')).toEqual({ celsius, flags });
  });
});

describe('accuracyCategory', () => {
  it.each([
    [null, null],
    [0, 'High'],
    [100, 'High'],
    [101, 'Medium'],
    [1000, 'Medium'],
    [1001, 'Low'],
  ])('puts %j meters in %j', (meters, expected) => {
    expect(accuracyCategory(meters)).toBe(expected);
  });
});

describe('parseAddress', () => {
  const parts = (street: string | null, locality: string | null, state: string | null, postal: string | null, country: string | null) => ({
    street,
    locality,
    state,
    postal_code: postal,
    country,
  });

  it.each([
    ['114 Hunts Point Market, Bronx, NY 10474, USA', parts(null, 'Bronx', 'NY', '10474', 'USA')],
    ['Boston, MA 02101, USA', parts(null, 'Boston', 'MA', '02101', 'USA')],
    ['London, UK', parts(null, 'London', null, null, 'UK')],
    ['Springfield, IL 62701', parts(null, 'Springfield', 'IL', '62701', null)],
    ['Suite 4, 1 Main St, Austin, TX 78701-1234, USA', parts(null, 'Austin', 'TX', '78701-1234', 'USA')],
    ['Tokyo', parts(null, null, null, null, null)],
  ])('splits %j', (formatted, expected) => {
    expect(parseAddress(formatted)).toEqual({ ...expected, full_address: formatted });
  });

  it.each([null, undefined, '', '   '])('returns null for %j', (formatted) => {
    expect(parseAddress(formatted)).toBeNull();
  });
});

describe('toDeviceAndReading', () => {
  it('maps the documents to a device seen at the reading time and a reading with every value', () => {
    expect(toDeviceAndReading(toPaxafe(sample('Standard Temperature Shipment')))).toEqual({
      device: {
        imei: '863257063350583',
        name: 'A571992',
        provider: 'Tive',
        type: 'Active',
        firstSeenAt: 1739215646000,
        lastSeenAt: 1739215646000,
      },
      reading: {
        timestamp: 1739215646000,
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
      },
    });
  });

  it('maps a missing accelerometer and address to null columns', () => {
    expect(toDeviceAndReading(toPaxafe(minimal)).reading).toMatchObject({
      accelerometerX: null,
      accelerometerY: null,
      accelerometerZ: null,
      accelerometerMagnitude: null,
      fullAddress: null,
    });
  });
});

describe('normalizeLocationSource', () => {
  it.each([
    [' GPS ', 'GPS'],
    ['wifi', 'WiFi'],
    ['Cell', 'Cellular'],
    ['satellite', null],
    ['constructor', null],
    ['__proto__', null],
    [undefined, null],
    [null, null],
    [42, null],
  ])('maps %j to %j', (raw, expected) => {
    expect(normalizeLocationSource(raw)).toBe(expected);
  });
});
