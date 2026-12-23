import { describe, expect, it } from 'vitest';
import { toPaxafe } from '../../src/transform/tive-to-paxafe.js';
import { validateLocation, validateSensor } from '../../src/validation/paxafe.js';
import { validateTive } from '../../src/validation/tive.js';
import { sampleExpectations, samples } from '../fixtures/sample-expectations.js';

describe('provided sample payloads', () => {
  it('has an expectation for every sample and a sample for every expectation', () => {
    expect(samples.map((entry) => entry.name).sort()).toEqual(Object.keys(sampleExpectations).sort());
  });

  for (const { name, payload } of samples) {
    if (sampleExpectations[name] === 'accepted') {
      it(`accepts "${name}" and maps it to valid PAXAFE DTOs`, () => {
        expect(validateTive(payload)).toBe(true);
        const { sensor, location } = toPaxafe(payload);
        expect(validateSensor(sensor)).toBe(true);
        expect(validateLocation(location)).toBe(true);
      });
    } else {
      it(`rejects "${name}"`, () => {
        expect(validateTive(payload)).toBe(false);
      });
    }
  }
});
