import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import { recordQuarantine, type QuarantineInput } from '../db/quarantine.js';
import { QUARANTINE_QUEUE } from '../queue/quarantine-queue.js';
import { TIVE_QUEUE } from '../queue/tive-queue.js';
import { createProcessor, jobFailureFields, logJobFailure } from './processor.js';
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
}: WorkerDeps) {
  const readingWorker = new Worker(tiveQueue, createProcessor({ db, logger }), { connection, concurrency });
  readingWorker.on('failed', logJobFailure(logger));

  const quarantineWorker = new Worker<QuarantineInput>(
    quarantineQueue,
    async (job) => ({ quarantine_uuid: await recordQuarantine(db, job.data) }),
    { connection, concurrency },
  );
  quarantineWorker.on('failed', (job, err) =>
    logger.warn({ job_id: job?.id, err: jobFailureFields(err) }, 'quarantine job failed'),
  );

  for (const worker of [readingWorker, quarantineWorker]) {
    worker.on('error', (err) => logger.error({ err: { message: err.message } }, 'worker error'));
  }

  const checkDependencies = createDependencyCheck({ pool, connection });
  const watchdog = startWatchdog({
    worker: allWorkers([readingWorker, quarantineWorker]),
    logger,
    checks: () => checkDependencies(WATCHDOG_CHECK_TIMEOUT_MS),
  });
  logger.info({ queues: [tiveQueue, quarantineQueue], concurrency }, 'worker started');

  return {
    async stop() {
      await watchdog.stop();
      await Promise.all([readingWorker.close(), quarantineWorker.close()]);
    },
  };
}
