import { Queue, type JobsOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { TivePayload } from '../transform/types.js';

export const TIVE_QUEUE = 'tive-webhooks';
export const TIVE_JOB_NAME = 'tive-reading';

export type TiveQueue = Queue<TivePayload>;

export function jobOptions(config: { JOB_ATTEMPTS: number; JOB_BACKOFF_MS: number }): JobsOptions {
  return {
    attempts: config.JOB_ATTEMPTS,
    backoff: { type: 'exponential', delay: config.JOB_BACKOFF_MS },
    removeOnComplete: { count: 1000, age: 86400 },
    removeOnFail: { count: 5000, age: 604800 },
  };
}

export function createQueue(
  connection: Redis,
  logger: Pick<Logger, 'warn'>,
  defaultJobOptions: JobsOptions,
  name = TIVE_QUEUE,
): TiveQueue {
  const queue: TiveQueue = new Queue<TivePayload>(name, { connection, defaultJobOptions });
  queue.on('error', (err: Error) => logger.warn({ err: { message: err.message } }, 'queue error'));
  return queue;
}
