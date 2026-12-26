import { ErrorCode } from 'bullmq';
import { sha256 } from '../lib/crypto.js';
import { withValkeyTimeout } from '../lib/valkey.js';
import type { TivePayload } from '../transform/types.js';
import { TIVE_JOB_NAME, type TiveQueue } from './tive-queue.js';

// The whole body is part of the key: an identical redelivery reuses the job, while a different payload for
// the same device and time gets its own job so the worker can report the conflict.
export function jobIdFor(payload: TivePayload): string {
  const body = sha256(JSON.stringify(payload)).toString('hex');
  return `tive-${sha256(`${payload.DeviceId}|${payload.EntryTimeEpoch}|${body}`).toString('hex')}`;
}

function isStateMismatch(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === ErrorCode.JobNotInState;
}

/** True when the payload matches a job that isn't failed: a byte-identical redelivery the worker never sees. */
async function enqueueOrRetry(queue: TiveQueue, payload: TivePayload, jobId: string): Promise<boolean> {
  const existing = await queue.getJob(jobId);
  if (!existing) {
    await queue.add(TIVE_JOB_NAME, payload, { jobId });
    return false;
  }
  if ((await existing.getState()) !== 'failed') return true;
  try {
    await existing.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
  } catch (err) {
    // A concurrent redelivery already moved the job out of `failed`.
    if (!isStateMismatch(err)) throw err;
  }
  return false;
}

export interface Enqueued {
  jobId: string;
  redelivered: boolean;
}

/** Enqueues a validated payload; redeliveries of failed jobs are retried, any other existing job is left alone. */
export async function enqueueTivePayload(queue: TiveQueue, payload: TivePayload, timeoutMs: number): Promise<Enqueued> {
  const jobId = jobIdFor(payload);
  // BullMQ waits for its connection internally, unbounded by the ioredis timeouts.
  const redelivered = await withValkeyTimeout(enqueueOrRetry(queue, payload, jobId), timeoutMs);
  return { jobId, redelivered };
}
