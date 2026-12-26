import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Executor } from '../db/client.js';
import { recordQuarantine, type QuarantineInput } from '../db/quarantine.js';
import { loggableError } from '../lib/errors.js';
import type { TivePayload } from '../transform/types.js';

export const RECONCILE_INTERVAL_MS = 60_000;
export const RECONCILE_PAGE = 100;
// BullMQ keeps at most this many failed jobs (removeOnFail), so a pass that reads this far has seen them all.
export const FAILED_JOBS_KEPT = 5000;
// Longer than failed jobs are kept (7 days), so a marker outlives the job it stands for.
const RECOVERED_TTL_MS = 8 * 24 * 60 * 60 * 1000;
// How long a claim holds while its quarantine write runs; a process that dies mid-write frees the job after this.
const CLAIM_TTL_MS = 5 * 60 * 1000;

// The processor writes the quarantine row before failing with one of these, so the payload is already durable.
const RECORDED_REASONS = new Set([
  'paxafe_transform_failed',
  'paxafe_validation_failed',
  'persist_rejected',
  'persist_retries_exhausted',
]);

interface FailedJob<T> {
  id?: string;
  data: T;
  failedReason: string;
  finishedOn?: number;
}

/**
 * One expiring key per recovered failure (job and failure time, so a later failure of the same job counts again).
 * `claim` is SET NX, so two workers reconciling at once can't both write the same failure.
 */
export interface RecoveredSet {
  claim(marker: string): Promise<boolean>;
  confirm(marker: string): Promise<void>;
  release(marker: string): Promise<void>;
}

export function valkeyRecoveredSet(client: Redis, prefix: string): RecoveredSet {
  const key = (marker: string) => `${prefix}:${marker}`;
  return {
    claim: async (marker) => (await client.set(key(marker), 'claimed', 'PX', CLAIM_TTL_MS, 'NX')) === 'OK',
    confirm: async (marker) => {
      await client.set(key(marker), 'recovered', 'PX', RECOVERED_TTL_MS);
    },
    release: async (marker) => {
      await client.del(key(marker));
    },
  };
}

export interface ReconcileDeps {
  db: Executor;
  readingQueue: Pick<Queue<TivePayload>, 'getFailed'>;
  quarantineQueue: Pick<Queue<QuarantineInput>, 'getFailed'>;
  recovered: RecoveredSet;
  logger: Pick<Logger, 'info' | 'warn'>;
  /** Told each recovery, so the pipeline's dead-letter count includes them. */
  onRecovered?: () => void;
}

async function* failedJobs<T>(queue: Pick<Queue<T>, 'getFailed'>): AsyncGenerator<FailedJob<T>> {
  for (let start = 0; start < FAILED_JOBS_KEPT; start += RECONCILE_PAGE) {
    const page = (await queue.getFailed(start, start + RECONCILE_PAGE - 1)) as FailedJob<T>[];
    yield* page;
    if (page.length < RECONCILE_PAGE) return;
  }
}

/**
 * A failed job whose payload never reached PostgreSQL (the database was down for its last attempt) lives only in
 * Valkey's failed set, which BullMQ trims by age (7 days) and count (5,000). This writes each one to the quarantine
 * and marks it recovered. Jobs are left in place: removing one could race a redelivery that just moved it back to
 * waiting, and retention removes them anyway. Every page of the failed set is read, so recovered jobs can't hide
 * older ones. Returns how many were recovered.
 */
export async function reconcileFailedJobs({
  db,
  readingQueue,
  quarantineQueue,
  recovered,
  logger,
  onRecovered,
}: ReconcileDeps): Promise<number> {
  let count = 0;
  const recover = async <T>(job: FailedJob<T>, input: QuarantineInput) => {
    const marker = `${job.id ?? ''}:${job.finishedOn ?? 0}`;
    if (!(await recovered.claim(marker))) return;
    try {
      await recordQuarantine(db, input);
    } catch (err) {
      await recovered.release(marker);
      throw err;
    }
    await recovered.confirm(marker);
    count += 1;
    onRecovered?.();
  };
  for await (const job of failedJobs(readingQueue)) {
    if (RECORDED_REASONS.has(job.failedReason)) continue;
    await recover(job, { stage: 'dead_letter', reason: 'persist_retries_exhausted: recovered', body: job.data });
  }
  for await (const job of failedJobs(quarantineQueue)) await recover(job, job.data);
  if (count > 0) logger.warn({ recovered: count }, 'failed jobs recovered into the quarantine');
  return count;
}

/** Runs the reconciler now and then on an interval, one pass at a time; a failed pass is retried on the next tick. */
export function startReconciler(deps: ReconcileDeps, intervalMs = RECONCILE_INTERVAL_MS) {
  let running: Promise<unknown> | null = null;
  const pass = () => {
    if (running) return;
    running = reconcileFailedJobs(deps)
      .catch((err: unknown) => deps.logger.warn({ err: loggableError(err) }, 'failed job reconciliation deferred'))
      .finally(() => {
        running = null;
      });
  };
  pass();
  const timer = setInterval(pass, intervalMs);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
