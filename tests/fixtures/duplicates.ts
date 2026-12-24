import { randomInt } from 'node:crypto';
import type { TivePayload } from '../../src/transform/types.js';
import { sample } from './sample-expectations.js';

/** A valid payload with a unique (DeviceId, EntryTimeEpoch), so tests never collide with each other. */
export function uniquePayload(overrides: Partial<TivePayload> = {}): TivePayload {
  return {
    ...sample('Standard Temperature Shipment'),
    DeviceId: String(10 ** 14 + randomInt(0, 2 ** 47)),
    EntryTimeEpoch: 1_700_000_000_000 + randomInt(0, 2 ** 40),
    ...overrides,
  };
}

/** Two valid payloads sharing (DeviceId, EntryTimeEpoch) but with different readings. */
export function duplicatePair(): [TivePayload, TivePayload] {
  const first = uniquePayload();
  return [first, { ...first, Temperature: { Celsius: 3.5 } }];
}
