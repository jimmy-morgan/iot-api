import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { storableQuarantine, type QuarantineInput } from '../db/quarantine.js';
import { withValkeyTimeout } from '../lib/valkey.js';

export const QUARANTINE_QUEUE = 'tive-quarantine';
export const QUARANTINE_JOB_NAME = 'quarantine';

export type QuarantineQueue = Queue<QuarantineInput>;

export function createQuarantineQueue(
  connection: Redis,
  logger: Pick<Logger, 'warn'>,
  defaultJobOptions: JobsOptions,
  name = QUARANTINE_QUEUE,
): QuarantineQueue {
  const queue: QuarantineQueue = new Queue<QuarantineInput>(name, { connection, defaultJobOptions });
  queue.on('error', (err: Error) => logger.warn({ err: { message: err.message } }, 'quarantine queue error'));
  return queue;
}

/**
 * Hands a rejected body to the worker, which stores it; the API itself never needs PostgreSQL to answer a
 * webhook. Best effort: the caller still answers 400 if Valkey refuses, and reports whether it was kept.
 */
export async function enqueueQuarantine(
  queue: QuarantineQueue,
  input: QuarantineInput,
  timeoutMs: number,
  logger: Pick<Logger, 'error'>,
): Promise<boolean> {
  try {
    // BullMQ serializes the job with JSON.stringify, which a body nested too deep would overflow, so the body is
    // made storable here, keeping the original's fingerprint.
    await withValkeyTimeout(queue.add(QUARANTINE_JOB_NAME, storableQuarantine(input)), timeoutMs);
    return true;
  } catch (err) {
    logger.error({ err: { message: (err as Error).message }, stage: input.stage }, 'quarantine enqueue failed');
    return false;
  }
}
