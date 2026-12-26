import type { Job, JobState } from 'bullmq';
import { withValkeyTimeout } from '../lib/valkey.js';
import type { TiveQueue } from './tive-queue.js';

export interface JobStatus {
  job_id: string;
  state: 'waiting' | 'active' | 'completed' | 'failed';
  outcome: 'stored' | 'duplicate' | 'conflict' | 'failed' | null;
  device_uuid?: string | null;
  reading_uuid?: string | null;
  failure_reason?: string;
}

// A retried database error's message embeds bound parameters, so only the worker's own codes are passed through.
const PASSED_FAILURE_REASON =
  /^(paxafe_transform_failed|paxafe_validation_failed|persist_rejected|persist_retries_exhausted|persist_conflict:[a-z_]+)$/;

type FinishedJob = Pick<Job, 'returnvalue' | 'failedReason'>;

function completedOutcome(returnvalue: unknown): Pick<JobStatus, 'outcome' | 'device_uuid' | 'reading_uuid'> {
  if (typeof returnvalue !== 'object' || returnvalue === null) return { outcome: null };
  const value = returnvalue as Record<string, unknown>;
  const text = (field: unknown) => (typeof field === 'string' ? field : null);
  if (value.status === 'duplicate' || value.status === 'conflict') {
    return { outcome: value.status, reading_uuid: text(value.reading_uuid) };
  }
  if (value.status !== 'stored') return { outcome: null };
  // Jobs completed before the devices/readings migration carry sensor_uuid, which the migration kept as the reading's.
  return {
    outcome: 'stored',
    device_uuid: text(value.device_uuid),
    reading_uuid: text(value.reading_uuid ?? value.sensor_uuid),
  };
}

export function mapJobStatus(jobId: string, state: JobState | 'unknown', job?: FinishedJob): JobStatus | null {
  switch (state) {
    case 'unknown':
      return null;
    case 'active':
      return { job_id: jobId, state, outcome: null };
    case 'completed':
      return { job_id: jobId, state, ...completedOutcome(job?.returnvalue) };
    case 'failed': {
      const reason = job?.failedReason;
      const passed = typeof reason === 'string' && PASSED_FAILURE_REASON.test(reason);
      return { job_id: jobId, state, outcome: 'failed', failure_reason: passed ? reason : 'persist_failed' };
    }
    default:
      return { job_id: jobId, state: 'waiting', outcome: null };
  }
}

async function readJobStatus(queue: TiveQueue, jobId: string): Promise<JobStatus | null> {
  // State first: BullMQ writes a finished job's state and result together, so the hash read after is never older.
  const state = await queue.getJobState(jobId);
  if (state !== 'completed' && state !== 'failed') return mapJobStatus(jobId, state);
  const job = await queue.getJob(jobId);
  return job ? mapJobStatus(jobId, state, job) : null;
}

/** The job's state and outcome, or null when it doesn't exist (any more). */
export function getJobStatus(queue: TiveQueue, jobId: string, timeoutMs: number): Promise<JobStatus | null> {
  return withValkeyTimeout(readJobStatus(queue, jobId), timeoutMs);
}
