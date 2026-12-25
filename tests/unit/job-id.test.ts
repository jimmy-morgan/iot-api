import { describe, expect, it } from 'vitest';
import { jobIdFor } from '../../src/queue/enqueue.js';
import type { TivePayload } from '../../src/transform/types.js';

describe('jobIdFor', () => {
  const reading: TivePayload = {
    DeviceId: '863257063350583',
    DeviceName: 'A571992',
    EntryTimeEpoch: 1739215646000,
    Temperature: { Celsius: 5 },
    Location: { Latitude: 40, Longitude: -73 },
  };

  it('is deterministic and safe for BullMQ ids', () => {
    expect(jobIdFor(reading)).toBe(jobIdFor(structuredClone(reading)));
    expect(jobIdFor(reading)).toMatch(/^tive-[0-9a-f]{64}$/);
  });

  it('differs for a different IMEI or timestamp', () => {
    expect(jobIdFor({ ...reading, DeviceId: '863257063350584' })).not.toBe(jobIdFor(reading));
    expect(jobIdFor({ ...reading, EntryTimeEpoch: 1739215646001 })).not.toBe(jobIdFor(reading));
  });

  it('differs for different values at the same IMEI and timestamp, so the worker sees the conflict', () => {
    expect(jobIdFor({ ...reading, Temperature: { Celsius: 7.25 } })).not.toBe(jobIdFor(reading));
  });
});
