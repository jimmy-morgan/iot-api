import { describe, expect, it, vi } from 'vitest';
import { ServiceUnavailableError } from '../../src/lib/errors.js';
import { getJobStatus, mapJobStatus } from '../../src/queue/job-status.js';
import type { TiveQueue } from '../../src/queue/tive-queue.js';

const JOB_ID = `tive-${'a'.repeat(64)}`;

describe('mapJobStatus', () => {
  it('maps an unknown job to null', () => {
    expect(mapJobStatus(JOB_ID, 'unknown')).toBeNull();
  });

  it.each(['waiting', 'delayed', 'prioritized', 'waiting-children'] as const)('reports %s as waiting', (state) => {
    expect(mapJobStatus(JOB_ID, state)).toEqual({ job_id: JOB_ID, state: 'waiting', outcome: null });
  });

  it('reports an active job without an outcome', () => {
    expect(mapJobStatus(JOB_ID, 'active')).toEqual({ job_id: JOB_ID, state: 'active', outcome: null });
  });

  it('reports a stored job with its UUIDs', () => {
    const returnvalue = { status: 'stored', device_uuid: 'd-uuid', reading_uuid: 'r-uuid' };
    expect(mapJobStatus(JOB_ID, 'completed', { returnvalue, failedReason: '' })).toEqual({
      job_id: JOB_ID,
      state: 'completed',
      outcome: 'stored',
      device_uuid: 'd-uuid',
      reading_uuid: 'r-uuid',
    });
  });

  it('reports a duplicate job with the reading already stored', () => {
    const returnvalue = { status: 'duplicate', reading_uuid: 'r-uuid' };
    expect(mapJobStatus(JOB_ID, 'completed', { returnvalue, failedReason: '' })).toEqual({
      job_id: JOB_ID,
      state: 'completed',
      outcome: 'duplicate',
      reading_uuid: 'r-uuid',
    });
  });

  it('reports a duplicate completed before reading_uuid was returned', () => {
    expect(mapJobStatus(JOB_ID, 'completed', { returnvalue: { status: 'duplicate' }, failedReason: '' })).toEqual({
      job_id: JOB_ID,
      state: 'completed',
      outcome: 'duplicate',
      reading_uuid: null,
    });
  });

  it('reports a conflict with the reading that won', () => {
    const returnvalue = { status: 'conflict', reading_uuid: 'r-uuid', quarantine_uuid: 'q-uuid' };
    expect(mapJobStatus(JOB_ID, 'completed', { returnvalue, failedReason: '' })).toEqual({
      job_id: JOB_ID,
      state: 'completed',
      outcome: 'conflict',
      reading_uuid: 'r-uuid',
    });
  });

  it('maps a job stored before the migration by its sensor UUID', () => {
    const returnvalue = { status: 'stored', sensor_uuid: 's-uuid', location_uuid: 'l-uuid' };
    expect(mapJobStatus(JOB_ID, 'completed', { returnvalue, failedReason: '' })).toMatchObject({
      outcome: 'stored',
      device_uuid: null,
      reading_uuid: 's-uuid',
    });
  });

  it.each([null, 'stored', 42, { status: 'other' }])('maps a completed job returning %j to no outcome', (returnvalue) => {
    expect(mapJobStatus(JOB_ID, 'completed', { returnvalue, failedReason: '' })).toEqual({
      job_id: JOB_ID,
      state: 'completed',
      outcome: null,
    });
  });

  it.each(['paxafe_transform_failed', 'paxafe_validation_failed', 'persist_conflict:uq_devices_uuid'])(
    'passes the worker reason %s through',
    (failedReason) => {
      expect(mapJobStatus(JOB_ID, 'failed', { returnvalue: undefined, failedReason })).toEqual({
        job_id: JOB_ID,
        state: 'failed',
        outcome: 'failed',
        failure_reason: failedReason,
      });
    },
  );

  it.each([
    'Failed query: insert into "readings" values ($1)\nparams: 40.81,Bronx',
    'persist_conflict:uq_devices_uuid; drop',
    undefined,
  ])('reports any other failure reason (%j) as persist_failed', (failedReason) => {
    const job = { returnvalue: undefined, failedReason } as unknown as Parameters<typeof mapJobStatus>[2];
    expect(mapJobStatus(JOB_ID, 'failed', job)).toMatchObject({ outcome: 'failed', failure_reason: 'persist_failed' });
  });
});

describe('getJobStatus', () => {
  function stubQueue(state: string, job?: unknown) {
    return {
      getJobState: vi.fn(async () => state),
      getJob: vi.fn(async () => job),
    };
  }
  const asQueue = (queue: ReturnType<typeof stubQueue>) => queue as unknown as TiveQueue;

  it('never fetches the job hash for a non-terminal state', async () => {
    const queue = stubQueue('active');
    await expect(getJobStatus(asQueue(queue), JOB_ID, 1000)).resolves.toMatchObject({ state: 'active' });
    expect(queue.getJob).not.toHaveBeenCalled();
  });

  it('returns null for an unknown job', async () => {
    await expect(getJobStatus(asQueue(stubQueue('unknown')), JOB_ID, 1000)).resolves.toBeNull();
  });

  it('returns null when a completed job is removed before its hash is read', async () => {
    await expect(getJobStatus(asQueue(stubQueue('completed', undefined)), JOB_ID, 1000)).resolves.toBeNull();
  });

  it('does not throw on a null return value or a missing failure reason', async () => {
    await expect(
      getJobStatus(asQueue(stubQueue('completed', { returnvalue: null })), JOB_ID, 1000),
    ).resolves.toMatchObject({ outcome: null });
    await expect(getJobStatus(asQueue(stubQueue('failed', {})), JOB_ID, 1000)).resolves.toMatchObject({
      failure_reason: 'persist_failed',
    });
  });

  it('turns a Valkey timeout into a 503', async () => {
    const queue = { getJobState: () => new Promise(() => {}), getJob: vi.fn() } as unknown as TiveQueue;
    await expect(getJobStatus(queue, JOB_ID, 10)).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});
