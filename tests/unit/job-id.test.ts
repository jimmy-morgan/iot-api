import { describe, expect, it } from 'vitest';
import { jobIdFor } from '../../src/queue/enqueue.js';

describe('jobIdFor', () => {
  const reading = { DeviceId: '863257063350583', EntryTimeEpoch: 1739215646000 };

  it('is deterministic and safe for BullMQ ids', () => {
    expect(jobIdFor(reading)).toBe(jobIdFor({ ...reading }));
    expect(jobIdFor(reading)).toMatch(/^tive-[0-9a-f]{64}$/);
  });

  it('differs for a different IMEI or timestamp', () => {
    expect(jobIdFor({ ...reading, DeviceId: '863257063350584' })).not.toBe(jobIdFor(reading));
    expect(jobIdFor({ ...reading, EntryTimeEpoch: 1739215646001 })).not.toBe(jobIdFor(reading));
  });
});
