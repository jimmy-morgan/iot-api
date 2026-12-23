import { readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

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
