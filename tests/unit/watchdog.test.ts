import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkDependencies, startWatchdog } from '../../src/worker/watchdog.js';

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

describe('checkDependencies', () => {
  it('is unhealthy without pinging when the connection is not ready', async () => {
    const ping = vi.fn(async () => 'PONG');
    const query = vi.fn(async () => ({}));
    const healthy = await checkDependencies({ pool: { query } as never, connection: { status: 'connecting', ping } as never }, 100);
    expect(healthy).toBe(false);
    expect(ping).not.toHaveBeenCalled();
  });

  it('is healthy when both checks answer', async () => {
    const healthy = await checkDependencies(
      { pool: { query: async () => ({}) } as never, connection: { status: 'ready', ping: async () => 'PONG' } as never },
      100,
    );
    expect(healthy).toBe(true);
  });

  it('times out and swallows checks that reject after the timer fired', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const late = (ms: number) => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), ms));
    const healthy = await checkDependencies(
      { pool: { query: () => late(30) } as never, connection: { status: 'ready', ping: () => late(30) } as never },
      5,
    );
    expect(healthy).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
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
