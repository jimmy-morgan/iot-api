import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakePostgres, fakeValkey, type FakeServer } from '../fixtures/fake-servers.js';

// Bundled two levels below the repo root so the worker's `../../schemas` and bare imports resolve as in dist/.
const cacheDir = fileURLToPath(new URL('../../node_modules/.cache/', import.meta.url));
const bundle = `${cacheDir}worker-${randomUUID()}.mjs`;

beforeAll(async () => {
  mkdirSync(cacheDir, { recursive: true });
  await build({
    entryPoints: [fileURLToPath(new URL('../../src/worker.ts', import.meta.url))],
    outfile: bundle,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
});

afterAll(() => rmSync(bundle, { force: true }));

async function startWorker(postgres: FakeServer, valkey: FakeServer) {
  const started = Date.now();
  const proc = spawn(process.execPath, [bundle], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      LOG_LEVEL: 'info',
      VALKEY_URL: `redis://127.0.0.1:${valkey.port}`,
      VALKEY_PASSWORD: 'test',
      VALKEY_CONNECT_TIMEOUT_MS: '1000',
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: String(postgres.port),
      POSTGRES_USER: 'test',
      POSTGRES_PASSWORD: 'test',
      POSTGRES_DB: 'test',
      DATABASE_POOL_MAX: '2',
      WORKER_CONCURRENCY: '1',
    },
  });
  let output = '';
  proc.stdout.on('data', (chunk) => (output += chunk));
  proc.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise<number | null>((resolve) => proc.on('exit', resolve));
  return { code, output, elapsedMs: Date.now() - started };
}

describe('worker startup', () => {
  it.each([
    ['a connected PostgreSQL query stalls', { stallQueries: true }, { stallPing: false }],
    ['a Valkey ping stalls', { stallQueries: false }, { stallPing: true }],
  ])('exits 1 within its bounds when %s, closing the probe connection', async (_name, pgOptions, valkeyOptions) => {
    const postgres = await fakePostgres(pgOptions);
    const valkey = await fakeValkey(valkeyOptions);
    try {
      const result = await startWorker(postgres, valkey);
      expect(result.code).toBe(1);
      expect(result.output).toContain('startup check failed');
      expect(result.elapsedMs).toBeLessThan(12_000);
      expect(postgres.closed()).toBe(1);
    } finally {
      await postgres.close();
      await valkey.close();
    }
  }, 20_000);
});
