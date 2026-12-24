import { describe, expect, it } from 'vitest';
import { normalizeLocationSource, toDeviceAndReading, toPaxafe } from '../../src/transform/tive-to-paxafe.js';
import type { TivePayload } from '../../src/transform/types.js';
import { sample } from '../fixtures/sample-expectations.js';

const minimal: TivePayload = {
  DeviceId: '866088073468442',
  DeviceName: 'D456789',
  EntryTimeEpoch: 1739474846000,
  Location: { Latitude: 35.6762, Longitude: 139.6503 },
};

describe('toPaxafe', () => {
  it('maps a full payload to nested sensor and location DTOs', () => {
    expect(toPaxafe(sample('Standard Temperature Shipment'))).toEqual({
      sensor: {
        device_id: 'A571992',
        device_imei: '863257063350583',
        timestamp: 1739215646000,
        provider: 'Tive',
        type: 'Active',
        temperature: 10.078125,
        humidity: 38.70000076293945,
        light_level: 0,
        accelerometer: { x: -0.5625, y: -0.4375, z: 0.6875, magnitude: 0.9901862198596787 },
      },
      location: {
        device_id: 'A571992',
        device_imei: '863257063350583',
        timestamp: 1739215646000,
        provider: 'Tive',
        type: 'Active',
        latitude: 40.810562,
        longitude: -73.879285,
        location_accuracy: 23,
        location_accuracy_category: null,
        location_source: 'WiFi',
        address: { full_address: '114 Hunts Point Market, Bronx, NY 10474, USA' },
        battery_level: 65,
        cellular_dbm: -100,
        wifi_access_points: 5,
      },
    });
  });

  it('maps every missing optional field to null', () => {
    const { sensor, location } = toPaxafe(minimal);
    expect(sensor).toMatchObject({ temperature: null, humidity: null, light_level: null, accelerometer: null });
    expect(location).toMatchObject({
      location_accuracy: null,
      location_source: null,
      address: { full_address: null },
      battery_level: null,
      cellular_dbm: null,
      wifi_access_points: null,
    });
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
      battery_level: 0,
      wifi_access_points: 0,
    });
  });

  it('keeps constants, a null accuracy category and the millisecond timestamp', () => {
    const { sensor, location } = toPaxafe(sample('Cellular Location Only'));
    for (const dto of [sensor, location]) {
      expect(dto).toMatchObject({ provider: 'Tive', type: 'Active', timestamp: 1739388446000 });
    }
    expect(location.location_accuracy_category).toBeNull();
  });

  it('copies fractional accuracy and battery readings unchanged', () => {
    const { location } = toPaxafe({
      ...minimal,
      Battery: { Percentage: 87.5 },
      Location: { ...minimal.Location, Accuracy: { Meters: 0.4 } },
    });
    expect(location.location_accuracy).toBe(0.4);
    expect(location.battery_level).toBe(87.5);
  });
});

describe('toDeviceAndReading', () => {
  it('maps the DTOs to a device seen at the reading time and a reading with every value', () => {
    const { sensor, location } = toPaxafe(sample('Standard Temperature Shipment'));
    expect(toDeviceAndReading(sensor, location)).toEqual({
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
        temperature: 10.078125,
        humidity: 38.70000076293945,
        lightLevel: 0,
        accelerometerX: -0.5625,
        accelerometerY: -0.4375,
        accelerometerZ: 0.6875,
        accelerometerMagnitude: 0.9901862198596787,
        latitude: 40.810562,
        longitude: -73.879285,
        locationAccuracy: 23,
        locationAccuracyCategory: null,
        locationSource: 'WiFi',
        fullAddress: '114 Hunts Point Market, Bronx, NY 10474, USA',
        batteryLevel: 65,
        cellularDbm: -100,
        wifiAccessPoints: 5,
      },
    });
  });

  it('maps a missing accelerometer to null columns', () => {
    const { sensor, location } = toPaxafe(minimal);
    expect(toDeviceAndReading(sensor, location).reading).toMatchObject({
      accelerometerX: null,
      accelerometerY: null,
      accelerometerZ: null,
      accelerometerMagnitude: null,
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
