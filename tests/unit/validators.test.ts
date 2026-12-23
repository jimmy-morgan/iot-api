import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toPaxafe } from '../../src/transform/tive-to-paxafe.js';
import { validateLocation } from '../../src/validation/paxafe.js';
import { validateTive } from '../../src/validation/tive.js';
import { sample } from '../fixtures/sample-expectations.js';

const schemaBytes = (file: string) => readFileSync(new URL(`../../schemas/${file}`, import.meta.url));

function valid(): Record<string, unknown> & { Location: Record<string, unknown> } {
  return sample('Standard Temperature Shipment') as never;
}

describe('Tive validator', () => {
  it('accepts a valid sample', () => {
    expect(validateTive(valid())).toBe(true);
  });

  it.each<[string, (payload: ReturnType<typeof valid>) => unknown]>([
    ['missing DeviceId', ({ DeviceId: _, ...rest }) => rest],
    ['missing DeviceName', ({ DeviceName: _, ...rest }) => rest],
    ['missing Location', ({ Location: _, ...rest }) => rest],
    ['missing Latitude', (p) => ({ ...p, Location: { ...p.Location, Latitude: undefined } })],
    ['missing Longitude', (p) => ({ ...p, Location: { ...p.Location, Longitude: undefined } })],
    ['empty DeviceId', (p) => ({ ...p, DeviceId: '' })],
    ['empty DeviceName', (p) => ({ ...p, DeviceName: '' })],
    ['numeric DeviceId', (p) => ({ ...p, DeviceId: 863257063350583 })],
    ['seconds EntryTimeEpoch', (p) => ({ ...p, EntryTimeEpoch: 1739561246 })],
    ['fractional EntryTimeEpoch', (p) => ({ ...p, EntryTimeEpoch: 1739215646000.5 })],
    ['latitude above 90', (p) => ({ ...p, Location: { ...p.Location, Latitude: 90.1 } })],
    ['latitude below -90', (p) => ({ ...p, Location: { ...p.Location, Latitude: -90.1 } })],
    ['longitude above 180', (p) => ({ ...p, Location: { ...p.Location, Longitude: 180.1 } })],
    ['longitude below -180', (p) => ({ ...p, Location: { ...p.Location, Longitude: -180.1 } })],
    ['fractional WifiAccessPointUsedCount', (p) => ({ ...p, Location: { ...p.Location, WifiAccessPointUsedCount: 0.4 } })],
    ['WifiAccessPointUsedCount above the integer column', (p) => ({ ...p, Location: { ...p.Location, WifiAccessPointUsedCount: 2147483648 } })],
    ['negative WifiAccessPointUsedCount', (p) => ({ ...p, Location: { ...p.Location, WifiAccessPointUsedCount: -1 } })],
    ['string Accuracy.Meters', (p) => ({ ...p, Location: { ...p.Location, Accuracy: { Meters: '0.4' } } })],
    ['array body', (p) => [p]],
  ])('rejects %s', (_name, mutate) => {
    const payload = JSON.parse(JSON.stringify(mutate(valid())));
    expect(validateTive(payload)).toBe(false);
  });

  it.each([0, 0.4, 5.0, null])('accepts Accuracy.Meters of %j', (meters) => {
    const payload = valid();
    expect(validateTive({ ...payload, Location: { ...payload.Location, Accuracy: { Meters: meters } } })).toBe(true);
  });

  it('accepts a missing Accuracy.Meters', () => {
    const payload = valid();
    expect(validateTive({ ...payload, Location: { ...payload.Location, Accuracy: {} } })).toBe(true);
  });

  it.each([87.5, null])('accepts Battery.Percentage of %j', (percentage) => {
    expect(validateTive({ ...valid(), Battery: { Percentage: percentage } })).toBe(true);
  });

  it('accepts a missing Battery.Percentage', () => {
    expect(validateTive({ ...valid(), Battery: {} })).toBe(true);
  });

  it.each([0, 2147483647, null])('accepts WifiAccessPointUsedCount of %j', (count) => {
    const payload = valid();
    expect(validateTive({ ...payload, Location: { ...payload.Location, WifiAccessPointUsedCount: count } })).toBe(true);
  });

  it('accepts zero coordinates', () => {
    const payload = valid();
    expect(validateTive({ ...payload, Location: { ...payload.Location, Latitude: 0, Longitude: 0 } })).toBe(true);
  });

  it('leaves the committed vendor schema unchanged', () => {
    const before = schemaBytes('tive-incoming-schema.json');
    expect(validateTive(valid())).toBe(true);
    expect(schemaBytes('tive-incoming-schema.json').equals(before)).toBe(true);
    expect(JSON.parse(before.toString()).properties.Battery.properties.Percentage.type).toEqual(['integer', 'null']);
  });
});

describe('PAXAFE location validator', () => {
  const location = () => toPaxafe(sample('Standard Temperature Shipment')).location;

  it('accepts fractional accuracy and battery readings', () => {
    expect(validateLocation({ ...location(), location_accuracy: 0.4, battery_level: 87.5 })).toBe(true);
  });

  it('keeps the battery bounds', () => {
    expect(validateLocation({ ...location(), battery_level: 100.5 })).toBe(false);
  });

  it('keeps wifi_access_points an integer', () => {
    expect(validateLocation({ ...location(), wifi_access_points: 2.5 })).toBe(false);
  });

  it('keeps wifi_access_points within the integer column', () => {
    expect(validateLocation({ ...location(), wifi_access_points: 2147483647 })).toBe(true);
    expect(validateLocation({ ...location(), wifi_access_points: 2147483648 })).toBe(false);
    expect(validateLocation({ ...location(), wifi_access_points: -1 })).toBe(false);
  });

  it('leaves the committed PX location schema unchanged', () => {
    const committed = JSON.parse(schemaBytes('px-location-schema.json').toString());
    expect(committed.properties.location_accuracy.type).toEqual(['integer', 'null']);
    expect(committed.properties.battery_level.type).toEqual(['integer', 'null']);
  });
});
