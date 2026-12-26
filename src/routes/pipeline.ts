import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { createMarkApiKey, requireApiKey } from '../auth/api-key.js';
import type { Db } from '../db/client.js';
import { percentile, readPipelineStats, WORKER_STALE_MS, type StoredStats } from '../lib/pipeline-stats.js';
import { withTimeout } from '../lib/timeout.js';
import { localFailedAuthLimitHook, localRateLimitHook } from '../plugins/rate-limit.js';
import type { TiveQueue } from '../queue/tive-queue.js';
import { errorSchemas, SECURITY } from './openapi.js';

export interface PipelineOptions {
  apiKey: string;
  queue: TiveQueue;
  db: Db;
  statsClient: Redis;
  statsPrefix?: string;
  timeoutMs: number;
  now?: () => number;
}

type Check = 'connected' | 'unreachable';

export const HEALTH_RATE_MAX = 120;
export const HEALTH_RATE_WINDOW_MS = 60_000;
export const HEALTH_FAILED_AUTH_MAX = 10;

const counts = {
  type: 'object',
  properties: Object.fromEntries(
    ['received', 'rejected', 'stored', 'duplicate', 'conflict', 'dead_letter'].map((name) => [name, { type: 'integer' }]),
  ),
};

const pipelineSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['operational', 'degraded', 'down'] },
    components: {
      type: 'object',
      properties: {
        api: { type: 'string', enum: ['accepting', 'not_accepting'] },
        valkey: { type: 'string', enum: ['connected', 'unreachable'] },
        postgres: { type: 'string', enum: ['connected', 'unreachable'] },
        worker: { type: 'string', enum: ['running', 'stale', 'unknown'] },
        worker_last_seen_at: { type: ['string', 'null'] },
      },
    },
    counts,
    counted_since: { type: ['string', 'null'] },
    stored_total: { type: ['integer', 'null'] },
    quarantined_total: { type: ['integer', 'null'] },
    queue: {
      type: ['object', 'null'],
      properties: Object.fromEntries(['waiting', 'active', 'delayed', 'failed'].map((name) => [name, { type: 'integer' }])),
    },
    latency_ms: {
      type: 'object',
      properties: {
        ingest_p95: { type: ['integer', 'null'] },
        end_to_end_p95: { type: ['integer', 'null'] },
        ingest_samples: { type: 'integer' },
        end_to_end_samples: { type: 'integer' },
      },
    },
    valkey_memory: {
      type: ['object', 'null'],
      properties: {
        used_bytes: { type: 'integer' },
        max_bytes: { type: ['integer', 'null'] },
        used_ratio: { type: ['number', 'null'] },
      },
    },
  },
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

// Valkey runs with noeviction, so when it fills up it refuses new jobs: past this share of maxmemory the pipeline
// is degraded before the webhook starts answering 503.
export const VALKEY_MEMORY_WARN_RATIO = 0.9;

export function parseMemoryInfo(info: string): { used_bytes: number; max_bytes: number | null; used_ratio: number | null } | null {
  const read = (name: string) => {
    const match = new RegExp(`^${name}:(\\d+)`, 'm').exec(info);
    return match ? Number(match[1]) : null;
  };
  const used = read('used_memory');
  if (used === null) return null;
  const max = read('maxmemory') || null;
  return { used_bytes: used, max_bytes: max, used_ratio: max ? Math.round((used / max) * 1000) / 1000 : null };
}

/**
 * One view of the whole pipeline: can the webhook accept, are Valkey, PostgreSQL and the worker up, what has
 * flowed through, how deep the queue is, and the p95 latencies. Every part is checked on its own, so the answer
 * still comes back (marked degraded or down) when one of them is out.
 */
export async function pipelineRoutes(fastify: FastifyInstance, options: PipelineOptions): Promise<void> {
  const now = options.now ?? Date.now;
  // Not the Valkey-backed limiter: that one fails closed, which would hide exactly the outage this view reports.
  // Wrong or missing keys are throttled per IP before the key check, valid ones by the shared limit after it.
  const onRequest = [
    createMarkApiKey(options.apiKey),
    localFailedAuthLimitHook(HEALTH_FAILED_AUTH_MAX, HEALTH_RATE_WINDOW_MS),
    requireApiKey,
    localRateLimitHook(HEALTH_RATE_MAX, HEALTH_RATE_WINDOW_MS),
  ];
  const settle = async <T>(work: Promise<T>): Promise<T | null> => {
    try {
      return await withTimeout(work, options.timeoutMs);
    } catch {
      return null;
    }
  };

  fastify.get(
    '/api/pipeline',
    {
      onRequest,
      schema: {
        tags: ['pipeline'],
        summary: 'Pipeline health: components, counts, queue depth and latency',
        security: SECURITY,
        response: { 200: pipelineSchema, ...errorSchemas(401, 429) },
      },
    },
    async () => {
      const [stats, totals, queueCounts, memoryInfo] = await Promise.all([
        settle<StoredStats>(readPipelineStats(options.statsClient, options.statsPrefix)),
        settle(
          options.db.execute<{ stored: string; quarantined: string }>(
            sql`SELECT (SELECT count(*) FROM readings) AS stored, (SELECT count(*) FROM quarantined_payloads) AS quarantined`,
          ),
        ),
        settle(options.queue.getJobCounts('waiting', 'active', 'delayed', 'failed')),
        settle(options.statsClient.info('memory')),
      ]);
      const memory = memoryInfo === null ? null : parseMemoryInfo(memoryInfo);
      const memoryTight = (memory?.used_ratio ?? 0) >= VALKEY_MEMORY_WARN_RATIO;
      const valkey: Check = stats ? 'connected' : 'unreachable';
      const postgres: Check = totals ? 'connected' : 'unreachable';
      const heartbeat = stats?.heartbeat ?? null;
      const worker = heartbeat === null ? (stats ? 'stale' : 'unknown') : now() - heartbeat <= WORKER_STALE_MS ? 'running' : 'stale';
      const status =
        valkey === 'unreachable'
          ? 'down'
          : postgres === 'connected' && worker === 'running' && !memoryTight
            ? 'operational'
            : 'degraded';
      const row = totals?.rows[0];
      return {
        status,
        components: {
          api: valkey === 'connected' ? 'accepting' : 'not_accepting',
          valkey,
          postgres,
          worker,
          worker_last_seen_at: iso(heartbeat),
        },
        counts: stats?.counts ?? {},
        counted_since: iso(stats?.since ?? null),
        stored_total: row ? Number(row.stored) : null,
        quarantined_total: row ? Number(row.quarantined) : null,
        queue: queueCounts
          ? {
              waiting: queueCounts.waiting ?? 0,
              active: queueCounts.active ?? 0,
              delayed: queueCounts.delayed ?? 0,
              failed: queueCounts.failed ?? 0,
            }
          : null,
        valkey_memory: memory,
        latency_ms: {
          ingest_p95: percentile(stats?.ingest ?? [], 0.95),
          end_to_end_p95: percentile(stats?.endToEnd ?? [], 0.95),
          ingest_samples: stats?.ingest.length ?? 0,
          end_to_end_samples: stats?.endToEnd.length ?? 0,
        },
      };
    },
  );
}
