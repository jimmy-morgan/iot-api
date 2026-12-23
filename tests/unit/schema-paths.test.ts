import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('schema paths', () => {
  const cwd = process.cwd();
  afterEach(() => {
    process.chdir(cwd);
    vi.resetModules();
  });

  it('loads the Tive and PAXAFE schemas from any working directory', async () => {
    vi.resetModules();
    process.chdir(mkdtempSync(`${tmpdir()}/iot-api-`));
    const { validateTive } = await import('../../src/validation/tive.js');
    const { validateSensor, validateLocation } = await import('../../src/validation/paxafe.js');
    expect(typeof validateTive).toBe('function');
    expect(typeof validateSensor).toBe('function');
    expect(typeof validateLocation).toBe('function');
  });
});
