import { describe, expect, it } from 'vitest';
import { toPaxafe } from '../../src/transform/tive-to-paxafe.js';
import { validateLocation, validateSensor } from '../../src/validation/paxafe.js';
import { validateTive } from '../../src/validation/tive.js';
import { acceptedSampleDtos, acceptedSampleMetadata, sampleExpectations, samples } from '../fixtures/sample-expectations.js';

describe('provided sample payloads', () => {
  it('has an expectation for every sample and a sample for every expectation', () => {
    expect(samples.map((entry) => entry.name).sort()).toEqual(Object.keys(sampleExpectations).sort());
  });

  it('has expected DTOs for exactly the accepted samples', () => {
    const accepted = Object.keys(sampleExpectations).filter((name) => sampleExpectations[name] === 'accepted');
    expect(Object.keys(acceptedSampleDtos).sort()).toEqual(accepted.sort());
  });

  for (const { name, payload } of samples) {
    if (sampleExpectations[name] === 'accepted') {
      it(`accepts "${name}" and maps it to its expected, valid PAXAFE DTOs`, () => {
        expect(validateTive(payload)).toBe(true);
        const { sensor, location, metadata } = toPaxafe(payload);
        expect({ sensor, location }).toEqual(acceptedSampleDtos[name]);
        expect({ probe: metadata.probe_temperature, flags: metadata.quality_flags }).toEqual(
          acceptedSampleMetadata[name],
        );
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
