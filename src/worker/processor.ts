import { UnrecoverableError, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import { recordQuarantine } from '../db/quarantine.js';
import { toDeviceAndReading, toPaxafe, type TransformResult } from '../transform/tive-to-paxafe.js';
import type { TivePayload } from '../transform/types.js';
import { validateLocation, validateSensor } from '../validation/paxafe.js';
import { persistReading, type PersistOverrides, type PersistResult } from './persist.js';

const UNIQUE_VIOLATION = '23505';
const DUPLICATE_CONSTRAINTS = new Set(['uq_readings_device_ts']);
const UNRECOVERABLE_CONSTRAINTS = new Set(['uq_devices_uuid', 'uq_readings_uuid']);

// Class 22 (data exception, such as a value out of range or an untranslatable character) and 54000 (program
// limit, such as an index row too large) fail the same way on every attempt, so retrying only burns time.
const PERMANENT_CODE = /^(22[0-9A-Z]{3}|54000)$/;

export type PersistErrorClass = 'duplicate' | 'unrecoverable' | 'permanent' | 'retry';

function pgErrorOf(err: unknown): { code?: unknown; constraint?: unknown } {
  // Drizzle wraps driver errors in DrizzleQueryError with the pg error as `cause`.
  const pgErr = (err as { cause?: unknown } | null)?.cause ?? err;
  return typeof pgErr === 'object' && pgErr !== null ? pgErr : {};
}

export function classifyPersistError(err: unknown): PersistErrorClass {
  const { code, constraint } = pgErrorOf(err);
  if (typeof code === 'string' && PERMANENT_CODE.test(code)) return 'permanent';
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
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  persistOverrides?: PersistOverrides;
}

export type ProcessorJob = Pick<Job<TivePayload>, 'id' | 'data'> &
  Partial<Pick<Job<TivePayload>, 'attemptsMade' | 'opts' | 'timestamp'>>;

const isLastAttempt = (job: ProcessorJob) =>
  job.opts?.attempts !== undefined && (job.attemptsMade ?? 0) + 1 >= job.opts.attempts;

export function createProcessor({ db, logger, persistOverrides }: ProcessorDeps) {
  return async (job: ProcessorJob): Promise<PersistResult> => {
    const context = { job_id: job.id, device_imei: job.data.DeviceId, timestamp: job.data.EntryTimeEpoch };

    // A database error while quarantining propagates and is retried, so the payload is never dropped.
    const reject = async (reason: string, detail: string, stage: 'transform' | 'dead_letter' = 'transform'): Promise<never> => {
      await recordQuarantine(db, { stage, reason: `${reason}: ${detail}`, body: job.data });
      throw new UnrecoverableError(reason);
    };

    let dto: TransformResult;
    try {
      dto = toPaxafe(job.data);
    } catch (err) {
      logger.error({ ...context, err }, 'paxafe transform failed');
      return reject('paxafe_transform_failed', err instanceof Error ? err.message : String(err));
    }
    const valid = validateSensor(dto.sensor) && validateLocation(dto.location);
    if (!valid) {
      const errors = validateSensor.errors ?? validateLocation.errors;
      logger.error({ ...context, errors }, 'paxafe validation failed');
      const first = errors?.[0];
      return reject('paxafe_validation_failed', first ? `${first.instancePath} ${first.message ?? ''}`.trim() : 'invalid');
    }

    try {
      const { device, reading } = toDeviceAndReading(dto);
      const input = {
        device,
        // The job was added when the webhook accepted the payload (or a replay re-sent it).
        reading: { ...reading, receivedAt: job.timestamp ? new Date(job.timestamp) : null },
        payloads: { tivePayload: job.data, paxafeSensor: dto.sensor, paxafeLocation: dto.location },
      };
      const result = await persistReading(db, input, persistOverrides);
      if (result.status === 'duplicate') logger.info(context, 'duplicate reading skipped');
      if (result.status === 'conflict') {
        logger.warn({ ...context, reading_uuid: result.reading_uuid }, 'conflicting reading quarantined');
      }
      return result;
    } catch (err) {
      const outcome = classifyPersistError(err);
      if (outcome === 'duplicate') {
        logger.info(context, 'duplicate reading skipped');
        return { status: 'duplicate', reading_uuid: null };
      }
      if (outcome === 'unrecoverable') {
        const { constraint } = pgErrorOf(err);
        logger.error({ ...context, constraint }, 'unrecoverable persistence conflict');
        throw new UnrecoverableError(`persist_conflict:${String(constraint)}`);
      }
      // Without a dead-letter record the payload would live only in Valkey's failed set, which expires.
      const { code } = pgErrorOf(err);
      const codeText = typeof code === 'string' ? code : 'unknown';
      if (outcome === 'permanent') {
        logger.error({ ...context, code: codeText }, 'permanent persistence error');
        return reject('persist_rejected', codeText, 'dead_letter');
      }
      if (isLastAttempt(job)) {
        logger.error({ ...context, code: codeText }, 'retries exhausted');
        return reject('persist_retries_exhausted', codeText, 'dead_letter');
      }
      throw err;
    }
  };
}
