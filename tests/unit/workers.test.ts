import { describe, expect, it, vi } from 'vitest';
import { allWorkers } from '../../src/worker/run.js';

function fakeWorker(paused = false) {
  let state = paused;
  return {
    isPaused: () => state,
    pause: vi.fn(async (_doNotWaitActive?: boolean) => {
      state = true;
    }),
    resume: vi.fn(() => {
      state = false;
    }),
  };
}

describe('allWorkers', () => {
  it('pauses and resumes every worker together', async () => {
    const workers = [fakeWorker(), fakeWorker()];
    const all = allWorkers(workers);
    expect(all.isPaused()).toBe(false);
    await all.pause(true);
    expect(workers.every((worker) => worker.pause.mock.calls[0]?.[0] === true)).toBe(true);
    expect(all.isPaused()).toBe(true);
    await all.resume();
    expect(all.isPaused()).toBe(false);
  });

  it('counts as paused only when every worker is', async () => {
    expect(allWorkers([fakeWorker(true), fakeWorker(false)]).isPaused()).toBe(false);
  });
});
