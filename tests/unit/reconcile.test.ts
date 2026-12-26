import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/client.js';
import { reconcileFailedJobs, startReconciler, type RecoveredSet } from '../../src/worker/reconcile.js';

let nextId = 0;
function failedJob(failedReason: string, data: unknown = { DeviceId: '1', EntryTimeEpoch: 1 }) {
  nextId += 1;
  return { id: `job-${nextId}`, finishedOn: 1000 + nextId, failedReason, data, remove: vi.fn(async () => {}) };
}

function recordingDb(fail = false) {
  const rows: Record<string, unknown>[] = [];
  const db = {
    insert: () => ({
      values: (row: Record<string, unknown>) => ({
        onConflictDoUpdate: () => ({
          returning: async () => {
            if (fail) throw new Error('connect ECONNREFUSED');
            rows.push(row);
            return [{ uuid: 'q' }];
          },
        }),
      }),
    }),
  } as unknown as Db;
  return { db, rows };
}

function memorySet(): RecoveredSet & { markers: Map<string, string> } {
  const markers = new Map<string, string>();
  return {
    markers,
    claim: async (marker: string) => {
      if (markers.has(marker)) return false;
      markers.set(marker, 'claimed');
      return true;
    },
    confirm: async (marker: string) => void markers.set(marker, 'recovered'),
    release: async (marker: string) => void markers.delete(marker),
  };
}

/** A queue whose getFailed pages through the given jobs like BullMQ's (newest first, inclusive end). */
function queueOf(jobs: ReturnType<typeof failedJob>[]) {
  return { getFailed: vi.fn(async (start: number, end: number) => jobs.slice(start, end + 1)) };
}

const logger = { info: vi.fn(), warn: vi.fn() };
const emptyQueue = () => queueOf([]);

describe('reconcileFailedJobs', () => {
  it('dead-letters failed jobs with no quarantine row, marks them, and never removes a job', async () => {
    const lost = failedJob('connect ECONNREFUSED 10.0.0.1:5432');
    const recorded = failedJob('persist_rejected');
    const quarantineJob = failedJob('timeout', { stage: 'validation', reason: 'bad', body: { DeviceId: '2' } });
    const { db, rows } = recordingDb();
    const recovered = memorySet();
    const deps = { db, readingQueue: queueOf([lost, recorded]), quarantineQueue: queueOf([quarantineJob]), recovered, logger };
    expect(await reconcileFailedJobs(deps as never)).toBe(2);
    expect(rows.map((row) => row.stage)).toEqual(['dead_letter', 'validation']);
    expect([lost, recorded, quarantineJob].some((job) => job.remove.mock.calls.length > 0)).toBe(false);
    expect(await reconcileFailedJobs(deps as never)).toBe(0);
    expect(rows).toHaveLength(2);
  });

  it('reaches an unrecovered job behind more than a page of recorded failures', async () => {
    const jobs = [...Array.from({ length: 150 }, () => failedJob('persist_rejected')), failedJob('connect ECONNREFUSED')];
    const { db, rows } = recordingDb();
    const readingQueue = queueOf(jobs);
    const deps = { db, readingQueue, quarantineQueue: emptyQueue(), recovered: memorySet(), logger };
    expect(await reconcileFailedJobs(deps as never)).toBe(1);
    expect(rows).toHaveLength(1);
    expect(readingQueue.getFailed.mock.calls).toEqual([
      [0, 99],
      [100, 199],
    ]);
  });

  it('recovers the same job again when it fails again later', async () => {
    const job = failedJob('connect ECONNREFUSED');
    const { db, rows } = recordingDb();
    const deps = { db, readingQueue: queueOf([job]), quarantineQueue: emptyQueue(), recovered: memorySet(), logger };
    await reconcileFailedJobs(deps as never);
    job.finishedOn += 60_000;
    await reconcileFailedJobs(deps as never);
    expect(rows).toHaveLength(2);
  });

  it('lets only one of two concurrent passes record a failure, and counts it', async () => {
    const job = failedJob('connect ECONNREFUSED');
    const { db, rows } = recordingDb();
    const recovered = memorySet();
    const onRecovered = vi.fn();
    const deps = { db, readingQueue: queueOf([job]), quarantineQueue: emptyQueue(), recovered, logger, onRecovered };
    const counts = await Promise.all([reconcileFailedJobs(deps as never), reconcileFailedJobs(deps as never)]);
    expect(counts.sort()).toEqual([0, 1]);
    expect(rows).toHaveLength(1);
    expect(onRecovered).toHaveBeenCalledTimes(1);
  });

  it('logs a deferred pass without the database error message, which can hold bound parameters', async () => {
    const warn = vi.fn();
    const leaky = Object.assign(new Error('Failed query: insert ... params: SECRET-SHIPMENT'), {
      query: 'insert',
      params: ['SECRET-SHIPMENT'],
      cause: Object.assign(new Error('boom'), { code: '57014' }),
    });
    const db = { insert: () => ({ values: () => ({ onConflictDoUpdate: () => ({ returning: async () => Promise.reject(leaky) }) }) }) };
    const reconciler = startReconciler(
      { db, readingQueue: queueOf([failedJob('x')]), quarantineQueue: emptyQueue(), recovered: memorySet(), logger: { info: vi.fn(), warn } } as never,
      60_000,
    );
    await reconciler.stop();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain('SECRET');
    expect(warn.mock.calls[0]![0]).toEqual({ err: { type: 'Error', code: '57014' } });
  });

  it('leaves a job unmarked when PostgreSQL is still down', async () => {
    const recovered = memorySet();
    const { db } = recordingDb(true);
    const deps = { db, readingQueue: queueOf([failedJob('x')]), quarantineQueue: emptyQueue(), recovered, logger };
    await expect(reconcileFailedJobs(deps as never)).rejects.toThrow('ECONNREFUSED');
    expect(recovered.markers.size).toBe(0);
  });

  it('never runs two passes at once', async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    const readingQueue = {
      getFailed: vi.fn(() => new Promise<never[]>((resolve) => (release = () => resolve([])))),
    };
    const reconciler = startReconciler(
      { db: recordingDb().db, readingQueue, quarantineQueue: emptyQueue(), recovered: memorySet(), logger } as never,
      1000,
    );
    await vi.advanceTimersByTimeAsync(3500);
    expect(readingQueue.getFailed).toHaveBeenCalledTimes(1);
    release();
    vi.useRealTimers();
    await reconciler.stop();
  });
});
