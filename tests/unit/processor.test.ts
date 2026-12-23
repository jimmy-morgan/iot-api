import { UnrecoverableError } from 'bullmq';
import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/client.js';
import type { TivePayload } from '../../src/transform/types.js';
import { classifyPersistError, createProcessor } from '../../src/worker/processor.js';
import { uniquePayload } from '../fixtures/duplicates.js';

function pgError(code: string, constraint?: string) {
  return Object.assign(new Error('pg error'), { code, constraint });
}

describe('classifyPersistError', () => {
  it.each([
    ['uq_paxafe_sensors_imei_ts', 'duplicate'],
    ['uq_paxafe_locations_imei_ts', 'duplicate'],
    ['uq_paxafe_sensors_uuid', 'unrecoverable'],
    ['uq_paxafe_locations_uuid', 'unrecoverable'],
    ['uq_paxafe_locations_sensor_id', 'unrecoverable'],
    ['some_other_constraint', 'retry'],
  ])('classifies 23505 on %s as %s, raw or wrapped by Drizzle', (constraint, expected) => {
    const raw = pgError('23505', constraint);
    expect(classifyPersistError(raw)).toBe(expected);
    expect(classifyPersistError(new DrizzleQueryError('insert ...', [], raw))).toBe(expected);
  });

  it.each([
    ['a non-unique SQLSTATE', pgError('40001', 'uq_paxafe_sensors_imei_ts')],
    ['a connection error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    ['a plain error', new Error('boom')],
    ['a non-error', undefined],
  ])('classifies %s as retry', (_name, err) => {
    expect(classifyPersistError(err)).toBe('retry');
  });
});

describe('processor', () => {
  const logger = { info: vi.fn(), error: vi.fn() };
  const unusedDb = {
    transaction: () => {
      throw new Error('database must not be reached');
    },
  } as unknown as Db;

  it('fails a job unrecoverably when the transform throws', async () => {
    const process = createProcessor({ db: unusedDb, logger });
    const withoutLocation = { ...uniquePayload(), Location: undefined } as unknown as TivePayload;
    const result = process({ id: 'job-1', data: withoutLocation });
    await expect(result).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(result).rejects.toThrow('paxafe_transform_failed');
  });

  it('fails a job unrecoverably when a DTO fails PAXAFE validation', async () => {
    const process = createProcessor({ db: unusedDb, logger });
    const payload = uniquePayload({ Battery: { Percentage: 150 } });
    const result = process({ id: 'job-2', data: payload });
    await expect(result).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(result).rejects.toThrow('paxafe_validation_failed');
  });

  it('classifies a persistence error after a successful transform', async () => {
    const failingDb = {
      transaction: async () => {
        throw new DrizzleQueryError('insert ...', [], pgError('23505', 'uq_paxafe_sensors_imei_ts'));
      },
    } as unknown as Db;
    const process = createProcessor({ db: failingDb, logger });
    await expect(process({ id: 'job-3', data: uniquePayload() })).resolves.toEqual({ status: 'duplicate' });
  });
});
