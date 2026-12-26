import { Writable } from 'node:stream';
import { UnrecoverableError } from 'bullmq';
import { DrizzleQueryError } from 'drizzle-orm';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/client.js';
import { loggerOptions } from '../../src/lib/logger.js';
import type { TivePayload } from '../../src/transform/types.js';
import { classifyPersistError, createProcessor, logJobFailure } from '../../src/worker/processor.js';
import { uniquePayload } from '../fixtures/duplicates.js';

function pgError(code: string, constraint?: string) {
  return Object.assign(new Error('pg error'), { code, constraint });
}

describe('classifyPersistError', () => {
  it.each([
    ['uq_readings_device_ts', 'duplicate'],
    ['uq_devices_uuid', 'unrecoverable'],
    ['uq_readings_uuid', 'unrecoverable'],
    ['uq_devices_imei', 'retry'],
    ['uq_paxafe_sensors_imei_ts', 'retry'],
    ['uq_paxafe_sensors_uuid', 'retry'],
    ['uq_paxafe_locations_sensor_id', 'retry'],
    ['some_other_constraint', 'retry'],
  ])('classifies 23505 on %s as %s, raw or wrapped by Drizzle', (constraint, expected) => {
    const raw = pgError('23505', constraint);
    expect(classifyPersistError(raw)).toBe(expected);
    expect(classifyPersistError(new DrizzleQueryError('insert ...', [], raw))).toBe(expected);
  });

  it.each([
    ['a non-unique SQLSTATE', pgError('40001', 'uq_readings_device_ts')],
    ['a connection error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    ['a plain error', new Error('boom')],
    ['a non-error', undefined],
  ])('classifies %s as retry', (_name, err) => {
    expect(classifyPersistError(err)).toBe('retry');
  });

  it.each(['22003', '22P05', '22001', '54000'])('classifies SQLSTATE %s as permanent', (code) => {
    expect(classifyPersistError(new DrizzleQueryError('insert ...', [], pgError(code)))).toBe('permanent');
  });
});

describe('processor', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  // Records quarantine inserts; a transaction (persisting a reading) must not be reached.
  function quarantineDb(insertError?: Error) {
    const rows: Record<string, unknown>[] = [];
    const db = {
      transaction: () => {
        throw new Error('database must not be reached');
      },
      insert: () => ({
        values: (row: Record<string, unknown>) => {
          rows.push(row);
          return {
            onConflictDoUpdate: () => ({
              returning: async () => {
                if (insertError) throw insertError;
                return [{ uuid: 'quarantine-uuid' }];
              },
            }),
          };
        },
      }),
    } as unknown as Db;
    return { db, rows };
  }

  it('quarantines and fails a job unrecoverably when the transform throws', async () => {
    const { db, rows } = quarantineDb();
    const process = createProcessor({ db, logger });
    const withoutLocation = { ...uniquePayload(), Location: undefined } as unknown as TivePayload;
    const result = process({ id: 'job-1', data: withoutLocation });
    await expect(result).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(result).rejects.toThrow('paxafe_transform_failed');
    expect(rows).toEqual([
      expect.objectContaining({ stage: 'transform', reason: expect.stringMatching(/^paxafe_transform_failed: /) }),
    ]);
  });

  it('quarantines and fails a job unrecoverably when a document fails PAXAFE validation', async () => {
    const { db, rows } = quarantineDb();
    const process = createProcessor({ db, logger });
    const payload = uniquePayload({ Battery: { Percentage: 150 } });
    const result = process({ id: 'job-2', data: payload });
    await expect(result).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(result).rejects.toThrow('paxafe_validation_failed');
    expect(rows).toEqual([
      expect.objectContaining({
        stage: 'transform',
        reason: 'paxafe_validation_failed: /battery_level must be <= 100',
        deviceImei: payload.DeviceId,
        body: payload,
      }),
    ]);
  });

  it('retries instead of failing when the quarantine itself cannot be written', async () => {
    const { db } = quarantineDb(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const process = createProcessor({ db, logger });
    const result = process({ id: 'job-4', data: uniquePayload({ Battery: { Percentage: 150 } }) });
    await expect(result).rejects.toThrow('ECONNREFUSED');
    await expect(result).rejects.not.toBeInstanceOf(UnrecoverableError);
  });

  it('classifies a persistence error after a successful transform', async () => {
    const failingDb = {
      transaction: async () => {
        throw new DrizzleQueryError('insert ...', [], pgError('23505', 'uq_readings_device_ts'));
      },
    } as unknown as Db;
    const process = createProcessor({ db: failingDb, logger });
    await expect(process({ id: 'job-3', data: uniquePayload() })).resolves.toEqual({
      status: 'duplicate',
      reading_uuid: null,
    });
  });
});

describe('processor dead letters', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  function failingDb(error: Error) {
    const rows: Record<string, unknown>[] = [];
    const db = {
      transaction: async () => {
        throw new DrizzleQueryError('insert ...', [], error);
      },
      insert: () => ({
        values: (row: Record<string, unknown>) => {
          rows.push(row);
          return { onConflictDoUpdate: () => ({ returning: async () => [{ uuid: 'dead-letter-uuid' }] }) };
        },
      }),
    } as unknown as Db;
    return { db, rows };
  }

  it('dead-letters a permanent data error at once instead of retrying', async () => {
    const { db, rows } = failingDb(pgError('22003'));
    const result = createProcessor({ db, logger })({ id: 'job-p', data: uniquePayload(), attemptsMade: 0, opts: { attempts: 5 } });
    await expect(result).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(result).rejects.toThrow('persist_rejected');
    expect(rows).toEqual([expect.objectContaining({ stage: 'dead_letter', reason: 'persist_rejected: 22003' })]);
  });

  it('retries a transient error before the last attempt without a dead letter', async () => {
    const { db, rows } = failingDb(pgError('40001'));
    const result = createProcessor({ db, logger })({ id: 'job-t', data: uniquePayload(), attemptsMade: 3, opts: { attempts: 5 } });
    await expect(result).rejects.not.toBeInstanceOf(UnrecoverableError);
    expect(rows).toEqual([]);
  });

  it('dead-letters a transient error on the last attempt', async () => {
    const { db, rows } = failingDb(pgError('40001'));
    const result = createProcessor({ db, logger })({ id: 'job-l', data: uniquePayload(), attemptsMade: 4, opts: { attempts: 5 } });
    await expect(result).rejects.toThrow('persist_retries_exhausted');
    expect(rows).toEqual([
      expect.objectContaining({ stage: 'dead_letter', reason: 'persist_retries_exhausted: 40001' }),
    ]);
  });
});

describe('logJobFailure', () => {
  function capture() {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    return { lines, logger: pino(loggerOptions('info'), stream) };
  }
  const job = { id: 'job-9', data: uniquePayload() };

  it('logs a retryable Drizzle failure without its bound reading values', () => {
    const { lines, logger } = capture();
    const markers = ['MARKER-LAT-12.3456', 'MARKER-ADDRESS-Main-St'];
    const err = new DrizzleQueryError('insert into "readings" values ($1, $2)', markers, pgError('40001'));
    expect(err.message).toContain(markers[0]);

    logJobFailure(logger)(job, err);

    for (const marker of markers) expect(lines[0]).not.toContain(marker);
    expect(lines[0]).not.toContain('Failed query');
    expect(JSON.parse(lines[0]!).err).toEqual({ reason: 'retry', code: '40001' });
  });

  it('logs the reason of an unrecoverable failure', () => {
    const { lines, logger } = capture();
    logJobFailure(logger)(job, new UnrecoverableError('paxafe_validation_failed'));
    expect(JSON.parse(lines[0]!)).toMatchObject({ job_id: 'job-9', err: { reason: 'paxafe_validation_failed' } });
  });
});
