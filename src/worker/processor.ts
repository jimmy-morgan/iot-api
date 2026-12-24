import { UnrecoverableError, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import { toLocationRow, toPaxafe, toSensorRow } from '../transform/tive-to-paxafe.js';
import type { TivePayload } from '../transform/types.js';
import { validateLocation, validateSensor } from '../validation/paxafe.js';
import { persistReading, type PersistOverrides, type PersistResult } from './persist.js';

const UNIQUE_VIOLATION = '23505';
const DUPLICATE_CONSTRAINTS = new Set(['uq_paxafe_sensors_imei_ts', 'uq_paxafe_locations_imei_ts']);
const UNRECOVERABLE_CONSTRAINTS = new Set([
  'uq_paxafe_sensors_uuid',
  'uq_paxafe_locations_uuid',
  'uq_paxafe_locations_sensor_id',
]);

export type PersistErrorClass = 'duplicate' | 'unrecoverable' | 'retry';

function pgErrorOf(err: unknown): { code?: unknown; constraint?: unknown } {
  // Drizzle wraps driver errors in DrizzleQueryError with the pg error as `cause`.
  const pgErr = (err as { cause?: unknown } | null)?.cause ?? err;
  return typeof pgErr === 'object' && pgErr !== null ? pgErr : {};
}

export function classifyPersistError(err: unknown): PersistErrorClass {
  const { code, constraint } = pgErrorOf(err);
  if (code !== UNIQUE_VIOLATION || typeof constraint !== 'string') return 'retry';
  if (DUPLICATE_CONSTRAINTS.has(constraint)) return 'duplicate';
  if (UNRECOVERABLE_CONSTRAINTS.has(constraint)) return 'unrecoverable';
  return 'retry';
}

// Drizzle's error message embeds the query's bound parameters, so only our own codes are logged.
export function jobFailureFields(err: unknown): { reason: string; code?: string } {
  if (err instanceof UnrecoverableError) return { reason: err.message };
  const { code } = pgErrorOf(err);
  return { reason: classifyPersistError(err), ...(typeof code === 'string' ? { code } : {}) };
}

export function logJobFailure(logger: Pick<Logger, 'warn'>) {
  return (job: Pick<Job<TivePayload>, 'id' | 'data'> | undefined, err: unknown): void =>
    logger.warn(
      { job_id: job?.id, device_imei: job?.data.DeviceId, timestamp: job?.data.EntryTimeEpoch, err: jobFailureFields(err) },
      'job failed',
    );
}

export interface ProcessorDeps {
  db: Db;
  logger: Pick<Logger, 'info' | 'error'>;
  persistOverrides?: PersistOverrides;
}

export function createProcessor({ db, logger, persistOverrides }: ProcessorDeps) {
  return async (job: Pick<Job<TivePayload>, 'id' | 'data'>): Promise<PersistResult> => {
    const context = { job_id: job.id, device_imei: job.data.DeviceId, timestamp: job.data.EntryTimeEpoch };

    let dto: ReturnType<typeof toPaxafe>;
    try {
      dto = toPaxafe(job.data);
    } catch (err) {
      logger.error({ ...context, err }, 'paxafe transform failed');
      throw new UnrecoverableError('paxafe_transform_failed');
    }
    if (!validateSensor(dto.sensor) || !validateLocation(dto.location)) {
      const errors = validateSensor.errors ?? validateLocation.errors;
      logger.error({ ...context, errors }, 'paxafe validation failed');
      throw new UnrecoverableError('paxafe_validation_failed');
    }

    try {
      const rows = { sensor: toSensorRow(dto.sensor), location: toLocationRow(dto.location) };
      const result = await persistReading(db, rows, persistOverrides);
      if (result.status === 'duplicate') logger.info(context, 'duplicate reading skipped');
      return result;
    } catch (err) {
      const outcome = classifyPersistError(err);
      if (outcome === 'duplicate') {
        logger.info(context, 'duplicate reading skipped');
        return { status: 'duplicate' };
      }
      if (outcome === 'unrecoverable') {
        const { constraint } = pgErrorOf(err);
        logger.error({ ...context, constraint }, 'unrecoverable persistence conflict');
        throw new UnrecoverableError(`persist_conflict:${String(constraint)}`);
      }
      throw err;
    }
  };
}
