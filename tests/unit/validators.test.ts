import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { toPaxafe } from '../../src/transform/tive-to-paxafe.js';
import { validateLocation, validateSensor } from '../../src/validation/paxafe.js';
import { createTiveValidator, MAX_FUTURE_SKEW_MS, validateTive } from '../../src/validation/tive.js';
import { sample } from '../fixtures/sample-expectations.js';

const schemaBytes = (file: string) => readFileSync(new URL(`../../schemas/${file}`, import.meta.url));

function valid(): Record<string, unknown> & { Location: Record<string, unknown> } {
  return sample('Standard Temperature Shipment') as never;
}

describe('Tive clock check', () => {
  const now = 1_800_000_000_000;
  const check = createTiveValidator(() => now);

  it('accepts a reading up to a day ahead of the server clock', () => {
    expect(check({ ...valid(), EntryTimeEpoch: now + MAX_FUTURE_SKEW_MS })).toBe(true);
    expect(check.errors).toBeNull();
  });

  it('rejects a reading more than a day ahead, naming the field', () => {
    expect(check({ ...valid(), EntryTimeEpoch: now + MAX_FUTURE_SKEW_MS + 1 })).toBe(false);
    expect(check.errors?.[0]).toMatchObject({
      instancePath: '/EntryTimeEpoch',
      message: 'must not be more than 24 hours ahead of the server clock',
    });
  });

  it('reports schema errors before the clock check', () => {
    expect(check({ ...valid(), EntryTimeEpoch: 1739561246 })).toBe(false);
    expect(check.errors?.[0]?.instancePath).toBe('/EntryTimeEpoch');
    expect(check.errors?.[0]?.keyword).toBe('minimum');
  });
});

describe('Tive storability', () => {
  const check = createTiveValidator();

  it('rejects a NUL character in any field, naming its path', () => {
    expect(check({ ...valid(), EntityName: 'BOX\u0000A' })).toBe(false);
    expect(check.errors?.[0]).toMatchObject({ instancePath: '/EntityName', keyword: 'storable' });
    expect(check({ ...valid(), Extra: { 'a\u0000b': 1 } })).toBe(false);
    expect(check.errors?.[0]?.instancePath).toBe('/Extra/a\u0000b');
  });

  it('rejects negative accuracy and an over-long indexed shipment ID', () => {
    const withAccuracy = (accuracy: Record<string, number>) => ({ ...valid(), Location: { ...valid().Location, Accuracy: accuracy } });
    expect(check(withAccuracy({ Meters: -5 }))).toBe(false);
    expect(check(withAccuracy({ Kilometers: -0.1 }))).toBe(false);
    expect(check(withAccuracy({ Meters: 0 }))).toBe(true);
    expect(check({ ...valid(), ShipmentId: 'x'.repeat(256) })).toBe(false);
  });
});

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
    ['a null character in DeviceId', (p) => ({ ...p, DeviceId: '86325706335058\u0000' })],
    ['a null character in DeviceName', (p) => ({ ...p, DeviceName: 'A571\u0000992' })],
    ['a null character in FormattedAddress', (p) => ({ ...p, Location: { ...p.Location, FormattedAddress: 'Bronx\u0000, NY' } })],
    ['a 256-character DeviceName', (p) => ({ ...p, DeviceName: 'A'.repeat(256) })],
    ['a 256-character multibyte DeviceName', (p) => ({ ...p, DeviceName: '𝄞'.repeat(256) })],
    ['an incompressible 12,000-byte DeviceName', (p) => ({ ...p, DeviceName: randomBytes(6000).toString('hex') })],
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

  it('accepts other control and non-ASCII characters in DeviceName and FormattedAddress', () => {
    const payload = valid();
    const text = { DeviceName: 'Kühl\u0001-Box ✓', Location: { ...payload.Location, FormattedAddress: 'Zürich\t8001' } };
    expect(validateTive({ ...payload, ...text })).toBe(true);
  });

  it.each(['A'.repeat(255), '𝄞'.repeat(255), 'ü'.repeat(255)])('accepts a 255-character DeviceName (%#)', (name) => {
    expect(validateTive({ ...valid(), DeviceName: name })).toBe(true);
  });

  it('accepts a null FormattedAddress', () => {
    const payload = valid();
    expect(validateTive({ ...payload, Location: { ...payload.Location, FormattedAddress: null } })).toBe(true);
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

  it('holds accuracy and battery to the schema integers', () => {
    expect(validateLocation({ ...location(), location_accuracy: 0.4 })).toBe(false);
    expect(validateLocation({ ...location(), battery_level: 87.5 })).toBe(false);
  });

  it('holds accuracy to a non-negative PostgreSQL integer', () => {
    expect(validateLocation({ ...location(), location_accuracy: -5 })).toBe(false);
    expect(validateLocation({ ...location(), location_accuracy: 2_147_483_648 })).toBe(false);
    expect(validateLocation({ ...location(), location_accuracy: 2_147_483_647 })).toBe(true);
  });

  it('accepts the documented accuracy categories only', () => {
    expect(validateLocation({ ...location(), location_accuracy_category: 'Low' })).toBe(true);
    expect(validateLocation({ ...location(), location_accuracy_category: 'Excellent' })).toBe(false);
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

  it.each<[string, (l: ReturnType<typeof location>) => unknown]>([
    ['device_id', (l) => ({ ...l, device_id: 'A571\u0000992' })],
    ['device_imei', (l) => ({ ...l, device_imei: '86325706335058\u0000' })],
    ['address.full_address', (l) => ({ ...l, address: { full_address: 'Bronx\u0000, NY' } })],
  ])('rejects a null character in %s', (_name, mutate) => {
    expect(validateLocation(mutate(location()))).toBe(false);
  });

  it('keeps device_id within the indexable length', () => {
    expect(validateLocation({ ...location(), device_id: '𝄞'.repeat(255) })).toBe(true);
    expect(validateLocation({ ...location(), device_id: '𝄞'.repeat(256) })).toBe(false);
  });

  it('leaves the committed PX location schema unchanged', () => {
    const committed = JSON.parse(schemaBytes('px-location-schema.json').toString());
    expect(committed.properties.location_accuracy.type).toEqual(['integer', 'null']);
    expect(committed.properties.battery_level.type).toEqual(['integer', 'null']);
  });
});

describe('PAXAFE sensor validator', () => {
  const sensor = () => toPaxafe(sample('Standard Temperature Shipment')).sensor;

  it('accepts a transformed sample', () => {
    expect(validateSensor(sensor())).toBe(true);
  });

  it.each(['device_id', 'device_imei'])('rejects a null character in %s', (field) => {
    expect(validateSensor({ ...sensor(), [field]: 'A571\u0000992' })).toBe(false);
  });

  it('keeps device_id within the indexable length', () => {
    expect(validateSensor({ ...sensor(), device_id: '𝄞'.repeat(255) })).toBe(true);
    expect(validateSensor({ ...sensor(), device_id: '𝄞'.repeat(256) })).toBe(false);
  });
});

describe('Tive storability limits', () => {
  const check = createTiveValidator();
  const nested = (depth: number) => JSON.parse(`{"Extra":${'['.repeat(depth)}${']'.repeat(depth)}}`) as object;

  it('rejects an unpaired surrogate anywhere, naming its path', () => {
    expect(check({ ...valid(), EntityName: 'BOX\ud800' })).toBe(false);
    expect(check.errors?.[0]).toMatchObject({ instancePath: '/EntityName', keyword: 'storable' });
    expect(check({ ...valid(), EntityName: 'Box \u{1F4E6}' })).toBe(true);
  });

  it('rejects nesting past 64 levels without overflowing the stack', () => {
    expect(check({ ...valid(), ...nested(63) })).toBe(true);
    expect(check({ ...valid(), ...nested(64) })).toBe(false);
    expect(check.errors?.[0]?.message).toBe('must not nest more than 64 levels deep');
    expect(check({ ...valid(), ...nested(200_000) })).toBe(false);
  });

  it('requires a non-negative account ID', () => {
    expect(check({ ...valid(), AccountId: -1 })).toBe(false);
    expect(check({ ...valid(), AccountId: -1e20 })).toBe(false);
    expect(check({ ...valid(), AccountId: 0 })).toBe(true);
  });
});
