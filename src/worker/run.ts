import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import { recordQuarantine, type QuarantineInput } from '../db/quarantine.js';
import { QUARANTINE_QUEUE } from '../queue/quarantine-queue.js';
import { TIVE_QUEUE } from '../queue/tive-queue.js';
import type { TivePayload } from '../transform/types.js';
import { createProcessor, jobFailureFields, logJobFailure } from './processor.js';
import { startReconciler, valkeyRecoveredSet } from './reconcile.js';
import type { PersistResult } from './persist.js';
import { loggableError } from '../lib/errors.js';
import { createPipelineStats, END_TO_END_LATENCY_KEY, WORKER_HEARTBEAT_MS } from '../lib/pipeline-stats.js';
import { createDependencyCheck, startWatchdog, type PausableWorker } from './watchdog.js';

const WATCHDOG_CHECK_TIMEOUT_MS = 2000;

export interface WorkerDeps {
  db: Db;
  pool: pg.Pool;
  connection: Redis;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  concurrency: number;
  tiveQueue?: string;
  quarantineQueue?: string;
  /** Where pipeline counters and the heartbeat go; tests pass their own so they leave the real ones alone. */
  statsPrefix?: string;
}

/** Pauses and resumes several workers as one, for the watchdog. */
export function allWorkers(workers: readonly PausableWorker[]): PausableWorker {
  return {
    isPaused: () => workers.every((worker) => worker.isPaused()),
    pause: async (doNotWaitActive) => {
      await Promise.all(workers.map((worker) => worker.pause(doNotWaitActive)));
    },
    resume: async () => {
      await Promise.all(workers.map((worker) => worker.resume()));
    },
  };
}

/** Starts the reading and quarantine workers plus the dependency watchdog; returns a stop function. */
export function startWorkers({
  db,
  pool,
  connection,
  logger,
  concurrency,
  tiveQueue = TIVE_QUEUE,
  quarantineQueue = QUARANTINE_QUEUE,
  statsPrefix,
}: WorkerDeps) {
  const readingWorker = new Worker(tiveQueue, createProcessor({ db, logger }), { connection, concurrency });
  readingWorker.on('failed', logJobFailure(logger));
  const stats = createPipelineStats(connection, statsPrefix);
  readingWorker.on('completed', (job, result: PersistResult) => {
    stats.increment(result.status);
    if (result.status === 'stored' && job.finishedOn) {
      stats.recordLatency(END_TO_END_LATENCY_KEY, job.finishedOn - job.timestamp);
    }
  });
  readingWorker.on('failed', (job, err) => {
    if (job && err.name === 'UnrecoverableError' && /^persist_(rejected|retries_exhausted)$/.test(err.message)) {
      stats.increment('dead_letter');
    }
  });
  stats.heartbeat();
  const heartbeat = setInterval(() => {
    if (!readingWorker.isPaused()) stats.heartbeat();
  }, WORKER_HEARTBEAT_MS);
  heartbeat.unref();

  const quarantineWorker = new Worker<QuarantineInput>(
    quarantineQueue,
    async (job) => ({ quarantine_uuid: await recordQuarantine(db, job.data) }),
    { connection, concurrency },
  );
  quarantineWorker.on('failed', (job, err) =>
    logger.warn({ job_id: job?.id, err: jobFailureFields(err) }, 'quarantine job failed'),
  );

  for (const worker of [readingWorker, quarantineWorker]) {
    worker.on('error', (err) => logger.error({ err: loggableError(err) }, 'worker error'));
  }

  const checkDependencies = createDependencyCheck({ pool, connection });
  const watchdog = startWatchdog({
    worker: allWorkers([readingWorker, quarantineWorker]),
    logger,
    checks: () => checkDependencies(WATCHDOG_CHECK_TIMEOUT_MS),
  });
  const readingQueueClient = new Queue<TivePayload>(tiveQueue, { connection });
  const quarantineQueueClient = new Queue<QuarantineInput>(quarantineQueue, { connection });
  for (const queue of [readingQueueClient, quarantineQueueClient]) {
    queue.on('error', (err: Error) => logger.warn({ err: loggableError(err) }, 'reconciler queue error'));
  }
  const reconciler = startReconciler({
    db,
    readingQueue: readingQueueClient,
    quarantineQueue: quarantineQueueClient,
    recovered: valkeyRecoveredSet(connection, `${tiveQueue}:recovered`),
    logger,
    onRecovered: () => stats.increment('dead_letter'),
  });
  logger.info({ queues: [tiveQueue, quarantineQueue], concurrency }, 'worker started');

  return {
    async stop() {
      clearInterval(heartbeat);
      await watchdog.stop();
      await reconciler.stop();
      await Promise.all([
        readingWorker.close(),
        quarantineWorker.close(),
        readingQueueClient.close(),
        quarantineQueueClient.close(),
      ]);
    },
  };
}
