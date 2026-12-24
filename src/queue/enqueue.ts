import { ErrorCode } from 'bullmq';
import { sha256 } from '../lib/crypto.js';
import { isValkeyUnavailable, ServiceUnavailableError } from '../lib/errors.js';
import { TimeoutError, withTimeout } from '../lib/timeout.js';
import type { TivePayload } from '../transform/types.js';
import { TIVE_JOB_NAME, type TiveQueue } from './tive-queue.js';

export function jobIdFor(payload: Pick<TivePayload, 'DeviceId' | 'EntryTimeEpoch'>): string {
  return `tive-${sha256(`${payload.DeviceId}|${payload.EntryTimeEpoch}`).toString('hex')}`;
}

function isStateMismatch(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === ErrorCode.JobNotInState;
}

async function enqueueOrRetry(queue: TiveQueue, payload: TivePayload, jobId: string): Promise<void> {
  const existing = await queue.getJob(jobId);
  if (!existing) {
    await queue.add(TIVE_JOB_NAME, payload, { jobId });
    return;
  }
  if ((await existing.getState()) !== 'failed') return;
  try {
    await existing.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
  } catch (err) {
    // A concurrent redelivery already moved the job out of `failed`.
    if (!isStateMismatch(err)) throw err;
  }
}

/** Enqueues a validated payload; redeliveries of failed jobs are retried, any other existing job is left alone. */
export async function enqueueTivePayload(queue: TiveQueue, payload: TivePayload, timeoutMs: number): Promise<string> {
  const jobId = jobIdFor(payload);
  try {
    // BullMQ waits for its connection internally, unbounded by the ioredis timeouts.
    await withTimeout(enqueueOrRetry(queue, payload, jobId), timeoutMs);
  } catch (err) {
    if (err instanceof TimeoutError || isValkeyUnavailable(err)) throw new ServiceUnavailableError({ cause: err });
    throw err;
  }
  return jobId;
}
