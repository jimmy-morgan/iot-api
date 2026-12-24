import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeValkeyClient, waitUntilReady } from '../../src/lib/valkey.js';

class FakeClient extends EventEmitter {
  constructor(
    public status: string,
    readonly quit: () => Promise<string> = vi.fn(async () => 'OK'),
  ) {
    super();
  }
  disconnect = vi.fn();
}

const asRedis = (client: FakeClient) => client as unknown as Redis;

describe('closeValkeyClient', () => {
  afterEach(() => vi.useRealTimers());

  it('quits a ready client', async () => {
    const client = new FakeClient('ready');
    await closeValkeyClient(asRedis(client));
    expect(client.quit).toHaveBeenCalled();
    expect(client.disconnect).not.toHaveBeenCalled();
  });

  it('disconnects when quit rejects', async () => {
    const client = new FakeClient('ready', vi.fn(async () => Promise.reject(new Error('Connection is closed.'))));
    await closeValkeyClient(asRedis(client));
    expect(client.disconnect).toHaveBeenCalled();
  });

  it('disconnects when quit hangs past the timer, leaving no timer or unhandled rejection', async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    let rejectQuit: (err: Error) => void = () => {};
    const client = new FakeClient('ready', () => new Promise((_, reject) => (rejectQuit = reject)));
    client.disconnect.mockImplementation(() => rejectQuit(new Error('Connection is closed.')));

    const closing = closeValkeyClient(asRedis(client));
    await vi.advanceTimersByTimeAsync(2000);
    await closing;
    expect(client.disconnect).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each(['connecting', 'reconnecting', 'end', 'wait'])('disconnects a %s client without quit', async (status) => {
    const client = new FakeClient(status);
    await closeValkeyClient(asRedis(client));
    expect(client.quit).not.toHaveBeenCalled();
    expect(client.disconnect).toHaveBeenCalled();
  });
});

describe('waitUntilReady', () => {
  afterEach(() => vi.useRealTimers());

  it('returns at once for a ready client', async () => {
    const client = new FakeClient('ready');
    await waitUntilReady(asRedis(client), 1000);
    expect(client.listenerCount('ready')).toBe(0);
  });

  it('resolves on a later ready event and clears its timer', async () => {
    vi.useFakeTimers();
    const client = new FakeClient('connecting');
    const waiting = waitUntilReady(asRedis(client), 1000);
    client.emit('ready');
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
    expect(client.listenerCount('ready')).toBe(0);
  });

  it('gives up quietly at the timeout and removes its listener', async () => {
    vi.useFakeTimers();
    const client = new FakeClient('connecting');
    const before = client.listenerCount('ready');
    const waiting = waitUntilReady(asRedis(client), 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await waiting;
    expect(client.listenerCount('ready')).toBe(before);
  });
});
