import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('schema paths', () => {
  const cwd = process.cwd();
  let tempDir: string | undefined;
  afterEach(() => {
    process.chdir(cwd);
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
    vi.resetModules();
  });

  it('loads the Tive and PAXAFE schemas from any working directory', async () => {
    vi.resetModules();
    tempDir = mkdtempSync(`${tmpdir()}/iot-api-`);
    process.chdir(tempDir);
    const { validateTive } = await import('../../src/validation/tive.js');
    const { validateSensor, validateLocation } = await import('../../src/validation/paxafe.js');
    expect(typeof validateTive).toBe('function');
    expect(typeof validateSensor).toBe('function');
    expect(typeof validateLocation).toBe('function');
  });
});
