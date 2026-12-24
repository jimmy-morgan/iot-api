import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const path = new URL('../../docker/postgres/init.sh', import.meta.url);

describe('docker/postgres/init.sh', () => {
  const script = readFileSync(path, 'utf8');

  it('runs under bash', () => {
    expect(script.split('\n')[0]).toBe('#!/usr/bin/env bash');
  });

  it('is executable, so the entrypoint runs it rather than sourcing it', () => {
    expect(statSync(path).mode & 0o111).not.toBe(0);
  });

  it('reads POSTGRES_TEST_DB safely under set -u', () => {
    expect(script).toContain('${POSTGRES_TEST_DB:-}');
  });
});

describe('docker/postgres/init.sh run against a psql stub', () => {
  let binDir: string;
  let log: string;

  beforeAll(() => {
    binDir = mkdtempSync(join(tmpdir(), 'iot-api-init-'));
    log = join(binDir, 'psql.log');
    writeFileSync(
      join(binDir, 'psql'),
      `#!/usr/bin/env bash\n{ echo "args: $*"; cat; } >> "${log}"\nexit "\${PSQL_EXIT:-0}"\n`,
    );
    chmodSync(join(binDir, 'psql'), 0o755);
  });

  afterEach(() => {
    rmSync(log, { force: true });
  });

  afterAll(() => {
    rmSync(binDir, { recursive: true, force: true });
  });

  function runInit(env: Record<string, string>) {
    return spawnSync(fileURLToPath(path), {
      encoding: 'utf8',
      env: { PATH: `${binDir}:${process.env.PATH}`, POSTGRES_USER: 'iot', POSTGRES_DB: 'iot', ...env },
    });
  }

  it.each<[string, Record<string, string>]>([
    ['unset', {}],
    ['empty', { POSTGRES_TEST_DB: '' }],
    ['equal to POSTGRES_DB', { POSTGRES_TEST_DB: 'iot' }],
  ])('skips without calling psql when POSTGRES_TEST_DB is %s', (_name, env) => {
    const result = runInit(env);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('no test database created');
    expect(existsSync(log)).toBe(false);
  });

  it('creates the distinct test database owned by POSTGRES_USER', () => {
    const result = runInit({ POSTGRES_TEST_DB: 'iot_test' });
    expect(result.status).toBe(0);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('args: -v ON_ERROR_STOP=1 --username iot --dbname iot');
    expect(calls).toContain('CREATE DATABASE "iot_test" OWNER "iot";');
  });

  it('exits nonzero when psql fails', () => {
    const result = runInit({ POSTGRES_TEST_DB: 'iot_test', PSQL_EXIT: '3' });
    expect(result.status).not.toBe(0);
  });
});
