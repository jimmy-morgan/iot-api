import { randomUUID } from 'node:crypto';
import { Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeValkeyClient, createValkeyClient, waitUntilReady } from '../../src/lib/valkey.js';
import { enqueueTivePayload } from '../../src/queue/enqueue.js';
import { createQueue, jobOptions, type TiveQueue } from '../../src/queue/tive-queue.js';
import type { TivePayload } from '../../src/transform/types.js';
import { uniquePayload } from '../fixtures/duplicates.js';
import { testApiConfig } from './helpers.js';

const JOB_ATTEMPTS = 6;
const TIMEOUT_MS = 2000;
const logger = { warn: () => {} };

describe('enqueueTivePayload redeliveries', () => {
  const config = testApiConfig({ JOB_BACKOFF_MS: '1' });
  const queueName = `tive-test-${randomUUID()}`;
  let queueConnection: Redis;
  let workerConnection: Redis;
  let queue: TiveQueue;

  beforeAll(async () => {
    queueConnection = createValkeyClient(config, 'queue', logger);
    workerConnection = createValkeyClient(config, 'worker', logger);
    await Promise.all([waitUntilReady(queueConnection, 5000), waitUntilReady(workerConnection, 5000)]);
    queue = createQueue(queueConnection, logger, jobOptions({ JOB_ATTEMPTS, JOB_BACKOFF_MS: 1 }), queueName);
  });
  afterAll(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
    await Promise.all([closeValkeyClient(queueConnection), closeValkeyClient(workerConnection)]);
  });

  /** Runs one worker until the job reaches `event` (after all retries for `failed`), then stops it. */
  async function settle(payload: TivePayload, event: 'completed' | 'failed', processor: () => Promise<unknown>) {
    const worker = new Worker(queueName, processor, { connection: workerConnection, autorun: false });
    const settled = new Promise<void>((resolve) => {
      worker.on(event, (job: Job | undefined) => {
        if (event === 'completed' || job?.attemptsMade === JOB_ATTEMPTS) resolve();
      });
    });
    const { jobId } = await enqueueTivePayload(queue, payload, TIMEOUT_MS);
    void worker.run();
    await settled;
    await worker.close();
    // The worker's event can fire before the job's state in Valkey catches up (a last retry still delayed).
    const deadline = Date.now() + TIMEOUT_MS;
    while ((await (await queue.getJob(jobId))!.getState()) !== event) {
      if (Date.now() > deadline) throw new Error(`job ${jobId} never reached ${event}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return jobId;
  }

  it('moves a failed job that exhausted its attempts back to waiting with a fresh retry budget', async () => {
    const payload = uniquePayload();
    const jobId = await settle(payload, 'failed', async () => {
      throw new Error('database down');
    });
    expect(await (await queue.getJob(jobId))!.getState()).toBe('failed');

    await expect(enqueueTivePayload(queue, payload, TIMEOUT_MS)).resolves.toEqual({ jobId, redelivered: false });
    const job = (await queue.getJob(jobId))!;
    expect(await job.getState()).toBe('waiting');
    expect(job.attemptsMade).toBe(0);
  });

  it('handles two concurrent redeliveries of a failed job', async () => {
    const payload = uniquePayload();
    const jobId = await settle(payload, 'failed', async () => {
      throw new Error('database down');
    });

    const results = await Promise.all([
      enqueueTivePayload(queue, payload, TIMEOUT_MS),
      enqueueTivePayload(queue, payload, TIMEOUT_MS),
    ]);
    expect(results.map((r) => r.jobId)).toEqual([jobId, jobId]);
    // One of them retries the failed job; the other may already find it waiting again and count as a duplicate.
    expect(results.some((r) => !r.redelivered)).toBe(true);
    const job = (await queue.getJob(jobId))!;
    expect(await job.getState()).toBe('waiting');
    expect(job.attemptsMade).toBe(0);
  });

  it('treats a redelivery of a completed job as a no-op', async () => {
    const payload = uniquePayload();
    const jobId = await settle(payload, 'completed', async () => ({ status: 'stored' }));

    await expect(enqueueTivePayload(queue, payload, TIMEOUT_MS)).resolves.toEqual({ jobId, redelivered: true });
    expect(await (await queue.getJob(jobId))!.getState()).toBe('completed');
  });
});
