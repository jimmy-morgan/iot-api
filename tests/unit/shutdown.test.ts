import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const child = fileURLToPath(new URL('../fixtures/shutdown-child.mjs', import.meta.url));

async function shutdown(mode: string, signals: NodeJS.Signals[]) {
  const proc = spawn(process.execPath, [child, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
    proc.on('exit', (exitCode, exitSignal) => resolve([exitCode, exitSignal])),
  );
  let stdout = '';
  await new Promise<void>((resolve) => {
    proc.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('ready')) resolve();
    });
  });
  for (const signal of signals) {
    proc.kill(signal);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const [code, signal] = await exited;
  return { code, signal, stdout };
}

describe('onShutdown', () => {
  it('exits 0 after a clean close', async () => {
    const result = await shutdown('ok', ['SIGTERM']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"message":"shutting down"');
    expect(result.stdout).toContain('{"close":1}');
  });

  it('exits 1 and logs when cleanup fails', async () => {
    const result = await shutdown('fail', ['SIGINT']);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('"message":"shutdown failed"');
  });

  it('exits 1 when cleanup hangs past the guard', async () => {
    const result = await shutdown('hang', ['SIGTERM']);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('"message":"shutdown timed out"');
  });

  it('closes once and still exits 0 when signals repeat during close', async () => {
    const result = await shutdown('slow', ['SIGTERM', 'SIGTERM', 'SIGINT']);
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(result.stdout.match(/"close"/g)).toHaveLength(1);
  });
});
