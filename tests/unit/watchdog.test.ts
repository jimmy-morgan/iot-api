import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDependencyCheck, startWatchdog } from '../../src/worker/watchdog.js';
import { fakePostgres } from '../fixtures/fake-servers.js';

function fakeWorker() {
  let paused = false;
  return {
    isPaused: vi.fn(() => paused),
    pause: vi.fn(async () => {
      paused = true;
    }),
    resume: vi.fn(async () => {
      paused = false;
    }),
  };
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const never = () => new Promise<never>(() => {});

function fakePool(query: () => Promise<unknown>) {
  const client = { query: vi.fn(query), release: vi.fn(), on: vi.fn(), off: vi.fn() };
  return { client, pool: { connect: vi.fn(async () => client) } };
}

function check(pool: unknown, connection: unknown) {
  return createDependencyCheck({ pool, connection } as never);
}

describe('createDependencyCheck', () => {
  it('is unhealthy without pinging or querying when the connection is not ready', async () => {
    const ping = vi.fn(async () => 'PONG');
    const { pool } = fakePool(async () => ({}));
    expect(await check(pool, { status: 'connecting', ping })(100)).toBe(false);
    expect(ping).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('is healthy when both checks answer, and returns the client to the pool', async () => {
    const { client, pool } = fakePool(async () => ({}));
    expect(await check(pool, { status: 'ready', ping: async () => 'PONG' })(100)).toBe(true);
    expect(client.release).toHaveBeenCalledWith();
  });

  it('destroys the probe client when its query stalls', async () => {
    const { client, pool } = fakePool(never);
    expect(await check(pool, { status: 'ready', ping: async () => 'PONG' })(10)).toBe(false);
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it('destroys a probe client that connects only after the timeout', async () => {
    const client = { query: vi.fn(), release: vi.fn(), on: vi.fn(), off: vi.fn() };
    let connected!: (c: typeof client) => void;
    const pool = { connect: () => new Promise((resolve) => (connected = resolve)) };
    expect(await check(pool, { status: 'ready', ping: async () => 'PONG' })(10)).toBe(false);
    connected(client);
    await new Promise((resolve) => setImmediate(resolve));
    expect(client.release).toHaveBeenCalledWith(true);
    expect(client.query).not.toHaveBeenCalled();
  });

  it('does not send another ping while an earlier one is outstanding', async () => {
    let answer!: (reply: string) => void;
    const ping = vi.fn(() => new Promise<string>((resolve) => (answer = resolve)));
    const { pool } = fakePool(async () => ({}));
    const checks = check(pool, { status: 'ready', ping });
    expect(await checks(10)).toBe(false);
    expect(await checks(10)).toBe(false);
    expect(ping).toHaveBeenCalledTimes(1);
    answer('PONG');
    await new Promise((resolve) => setImmediate(resolve));
    expect(await checks(10)).toBe(false);
    expect(ping).toHaveBeenCalledTimes(2);
  });

  it('times out and swallows checks that reject after the timer fired', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const late = () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 30));
    const { pool } = fakePool(late);
    expect(await check(pool, { status: 'ready', ping: late })(5)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('closes a real pool connection whose query stalls, so pool.end() completes', async () => {
    const server = await fakePostgres({ stallQueries: true });
    const pool = new pg.Pool({ host: '127.0.0.1', port: server.port, user: 'u', database: 'd' });
    try {
      expect(await check(pool, { status: 'ready', ping: async () => 'PONG' })(200)).toBe(false);
      await expect(pool.end()).resolves.toBeUndefined();
      await vi.waitFor(() => expect(server.closed()).toBe(1));
    } finally {
      await server.close();
    }
  });

  it('is unhealthy without an uncaught exception when a real probe connection drops mid-query', async () => {
    const server = await fakePostgres({ stallQueries: false, dropQueries: true });
    const pool = new pg.Pool({ host: '127.0.0.1', port: server.port, user: 'u', database: 'd' });
    const poolErrors = vi.fn();
    pool.on('error', poolErrors);
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    try {
      expect(await check(pool, { status: 'ready', ping: async () => 'PONG' })(1000)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).not.toHaveBeenCalled();
      expect(pool.totalCount).toBe(0);
      await expect(pool.end()).resolves.toBeUndefined();
    } finally {
      process.off('uncaughtException', uncaught);
      await server.close();
    }
  });
});

describe('startWatchdog', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('pauses once during an outage and resumes once on recovery', async () => {
    const worker = fakeWorker();
    let healthy = false;
    const watchdog = startWatchdog({ worker, logger, checks: async () => healthy, intervalMs: 100 });

    await vi.advanceTimersByTimeAsync(350);
    expect(worker.pause).toHaveBeenCalledTimes(1);
    expect(worker.pause).toHaveBeenCalledWith(true);

    healthy = true;
    await vi.advanceTimersByTimeAsync(300);
    expect(worker.resume).toHaveBeenCalledTimes(1);
    await watchdog.stop();
  });

  it('makes no calls while healthy', async () => {
    const worker = fakeWorker();
    const watchdog = startWatchdog({ worker, logger, checks: async () => true, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(500);
    expect(worker.pause).not.toHaveBeenCalled();
    expect(worker.resume).not.toHaveBeenCalled();
    await watchdog.stop();
  });

  it('does not overlap a slow check', async () => {
    const worker = fakeWorker();
    const checks = vi.fn(() => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 250)));
    const watchdog = startWatchdog({ worker, logger, checks, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(300);
    expect(checks).toHaveBeenCalledTimes(1);
    const stopped = watchdog.stop();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
  });

  it('retries a rejected pause on the next tick', async () => {
    const worker = fakeWorker();
    worker.pause.mockRejectedValueOnce(new Error('pause failed'));
    const watchdog = startWatchdog({ worker, logger, checks: async () => false, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(worker.isPaused()).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(worker.pause).toHaveBeenCalledTimes(2);
    expect(worker.isPaused()).toBe(true);
    await watchdog.stop();
  });

  it('stops ticking and ignores a tick that finishes after stop()', async () => {
    const worker = fakeWorker();
    const checks = vi.fn(() => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)));
    const watchdog = startWatchdog({ worker, logger, checks, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    const stopped = watchdog.stop();
    await vi.advanceTimersByTimeAsync(500);
    await stopped;
    expect(checks).toHaveBeenCalledTimes(1);
    expect(worker.pause).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
