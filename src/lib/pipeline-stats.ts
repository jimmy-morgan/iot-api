import type { Redis } from 'ioredis';

// Counters and latency samples for the pipeline health view. They live in Valkey next to the queue, so the API
// and the worker share them; they start over when Valkey loses its data, and the answer says since when.
export const DEFAULT_STATS_PREFIX = 'pipeline';
export const INGEST_LATENCY_KEY = 'latency:ingest';
export const END_TO_END_LATENCY_KEY = 'latency:end_to_end';
const keys = (prefix: string) => ({
  counters: `${prefix}:counters`,
  heartbeat: `${prefix}:worker:heartbeat`,
  latency: (name: string) => `${prefix}:${name}`,
});
export const LATENCY_SAMPLES = 500;
export const WORKER_HEARTBEAT_MS = 5000;
export const WORKER_STALE_MS = 30_000;

// Only events with no table behind them; /api/pipeline reads the other counts from PostgreSQL.
export const COUNTER_NAMES = ['received', 'duplicate'] as const;
export type CounterName = (typeof COUNTER_NAMES)[number];

export interface PipelineStats {
  increment(name: CounterName): void;
  recordLatency(key: typeof INGEST_LATENCY_KEY | typeof END_TO_END_LATENCY_KEY, ms: number): void;
  heartbeat(): void;
}

/** Best effort and fire-and-forget: a stats write must never slow down or fail a webhook or a job. */
export function createPipelineStats(
  client: Redis,
  prefix = DEFAULT_STATS_PREFIX,
  now: () => number = Date.now,
): PipelineStats {
  const key = keys(prefix);
  const quietly = (work: Promise<unknown>) => void work.catch(() => {});
  return {
    increment(name) {
      quietly(client.multi().hsetnx(key.counters, 'since', String(now())).hincrby(key.counters, name, 1).exec());
    },
    recordLatency(name, ms) {
      const list = key.latency(name);
      quietly(client.multi().lpush(list, String(Math.max(0, Math.round(ms)))).ltrim(list, 0, LATENCY_SAMPLES - 1).exec());
    },
    heartbeat() {
      quietly(client.set(key.heartbeat, String(now()), 'PX', WORKER_STALE_MS * 2));
    },
  };
}

export function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]!;
}

export interface StoredStats {
  counts: Record<CounterName, number>;
  since: number | null;
  ingest: number[];
  endToEnd: number[];
  heartbeat: number | null;
}

export async function readPipelineStats(client: Redis, prefix = DEFAULT_STATS_PREFIX): Promise<StoredStats> {
  const key = keys(prefix);
  const [counters, ingest, endToEnd, heartbeat] = await Promise.all([
    client.hgetall(key.counters),
    client.lrange(key.latency(INGEST_LATENCY_KEY), 0, -1),
    client.lrange(key.latency(END_TO_END_LATENCY_KEY), 0, -1),
    client.get(key.heartbeat),
  ]);
  const counts = Object.fromEntries(COUNTER_NAMES.map((name) => [name, Number(counters[name] ?? 0)])) as Record<
    CounterName,
    number
  >;
  return {
    counts,
    since: counters.since ? Number(counters.since) : null,
    ingest: ingest.map(Number),
    endToEnd: endToEnd.map(Number),
    heartbeat: heartbeat ? Number(heartbeat) : null,
  };
}
