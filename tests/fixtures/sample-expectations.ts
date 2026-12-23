import { readFileSync } from 'node:fs';
import type { TivePayload } from '../../src/transform/types.js';

export interface Sample {
  name: string;
  payload: TivePayload;
}

export const samples: Sample[] = JSON.parse(
  readFileSync(new URL('./sample-tive-payloads.json', import.meta.url), 'utf8'),
).payloads;

export function sample(name: string): TivePayload {
  const found = samples.find((entry) => entry.name === name);
  if (!found) throw new Error(`No sample named ${name}`);
  return structuredClone(found.payload);
}

export type SampleExpectation = 'accepted' | 'rejected_400';

export const sampleExpectations: Record<string, SampleExpectation> = {
  'Standard Temperature Shipment': 'accepted',
  'Device A571992 Reading': 'rejected_400',
  'GPS Location Shipment': 'accepted',
  'Vaccine Shipment Checkpoint': 'accepted',
  'Device Name Only': 'rejected_400',
  'Biologics Replenishment Shipment': 'rejected_400',
  'Cellular Location Only': 'accepted',
  'Standard Temperature Shipment Update': 'rejected_400',
  'Device A571992 Follow-up Reading': 'rejected_400',
  'Clinical Supply Shipment': 'accepted',
  'Minimal Data Payload': 'accepted',
  'Vaccine Shipment Southbound': 'accepted',
  'Entity and Device Name': 'rejected_400',
};
