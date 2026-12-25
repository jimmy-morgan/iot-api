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

interface Address {
  street: string | null;
  locality: string | null;
  state: string | null;
  postal_code: string | null;
  country: string | null;
  full_address: string;
}

interface Reading {
  deviceId: string;
  imei: string;
  timestamp: number;
  temperature: number;
  humidity: number | null;
  light: number | null;
  accelerometer: { x: number; y: number; z: number; magnitude: number } | null;
  latitude: number;
  longitude: number;
  accuracy: number | null;
  category: 'High' | 'Medium' | 'Low' | null;
  source: string | null;
  address: Address | null;
  battery: number | null;
  dbm: number | null;
  wifi: number | null;
}

const address = (
  full_address: string,
  street: string | null,
  locality: string,
  state: string | null,
  postal_code: string | null,
  country: string,
): Address => ({ street, locality, state, country, postal_code, full_address });

function dtos(r: Reading) {
  const common = { device_id: r.deviceId, device_imei: r.imei, timestamp: r.timestamp, provider: 'Tive', type: 'Active' };
  return {
    sensor: {
      ...common,
      temperature: r.temperature,
      humidity: r.humidity,
      light_level: r.light,
      accelerometer: r.accelerometer,
      tilt: null,
      box_open: null,
    },
    location: {
      ...common,
      latitude: r.latitude,
      longitude: r.longitude,
      altitude: null,
      location_accuracy: r.accuracy,
      location_accuracy_category: r.category,
      location_source: r.source,
      address: r.address,
      battery_level: r.battery,
      cellular_dbm: r.dbm,
      cellular_network_type: null,
      cellular_operator: null,
      wifi_access_points: r.wifi,
    },
  };
}

/** The PAXAFE documents each accepted sample must map to, written out from the sample file. */
export const acceptedSampleDtos: Record<string, ReturnType<typeof dtos>> = {
  'Standard Temperature Shipment': dtos({
    deviceId: 'A571992',
    imei: '863257063350583',
    timestamp: 1739215646000,
    temperature: 10.08,
    humidity: 38.7,
    light: 0,
    accelerometer: { x: -0.563, y: -0.438, z: 0.688, magnitude: 0.99 },
    latitude: 40.810562,
    longitude: -73.879285,
    accuracy: 23,
    category: 'High',
    source: 'WiFi',
    address: address('114 Hunts Point Market, Bronx, NY 10474, USA', '114 Hunts Point Market', 'Bronx', 'NY', '10474', 'USA'),
    battery: 65,
    dbm: -100,
    wifi: 5,
  }),
  'GPS Location Shipment': dtos({
    deviceId: 'B234567',
    imei: '866088073468440',
    timestamp: 1739302046000,
    temperature: 4.5,
    humidity: 55.3,
    light: 125.5,
    accelerometer: { x: 0.125, y: -0.25, z: 0.98, magnitude: 1.012 },
    latitude: 37.7749,
    longitude: -122.4194,
    accuracy: 5,
    category: 'High',
    source: 'GPS',
    address: address('San Francisco, CA 94102, USA', null, 'San Francisco', 'CA', '94102', 'USA'),
    battery: 82,
    dbm: -75,
    wifi: 0,
  }),
  'Vaccine Shipment Checkpoint': dtos({
    deviceId: 'B234567',
    imei: '866088073468440',
    timestamp: 1739305646000,
    temperature: 4.63,
    humidity: 55,
    light: 0,
    accelerometer: { x: 0.125, y: -0.25, z: 0.976, magnitude: 1.01 },
    latitude: 37.5407,
    longitude: -77.436,
    accuracy: 5,
    category: 'High',
    source: 'GPS',
    address: address('Richmond, VA 23219, USA', null, 'Richmond', 'VA', '23219', 'USA'),
    battery: 82,
    dbm: -74,
    wifi: 0,
  }),
  'Cellular Location Only': dtos({
    deviceId: 'C345678',
    imei: '866088073468441',
    timestamp: 1739388446000,
    temperature: -18.5,
    humidity: 25,
    light: 0,
    accelerometer: { x: 0, y: 0, z: 0.995, magnitude: 0.995 },
    latitude: 51.5074,
    longitude: -0.1278,
    accuracy: 500,
    category: 'Medium',
    source: 'Cellular',
    address: address('London, UK', null, 'London', null, null, 'UK'),
    battery: 45,
    dbm: -90,
    wifi: 0,
  }),
  'Clinical Supply Shipment': dtos({
    deviceId: 'F678901',
    imei: '866088073468444',
    timestamp: 1739734046000,
    temperature: 6.13,
    humidity: 41,
    light: 3.2,
    accelerometer: { x: -0.063, y: 0.016, z: 0.996, magnitude: 0.998 },
    latitude: 43.0731,
    longitude: -89.4012,
    accuracy: 31,
    category: 'High',
    source: 'WiFi',
    address: address('Madison, WI 53703, USA', null, 'Madison', 'WI', '53703', 'USA'),
    battery: 58,
    dbm: -88,
    wifi: 6,
  }),
  'Minimal Data Payload': dtos({
    deviceId: 'D456789',
    imei: '866088073468442',
    timestamp: 1739474846000,
    temperature: 22,
    humidity: null,
    light: null,
    accelerometer: null,
    latitude: 35.6762,
    longitude: 139.6503,
    accuracy: null,
    category: null,
    source: null,
    address: null,
    battery: null,
    dbm: null,
    wifi: null,
  }),
  'Vaccine Shipment Southbound': dtos({
    deviceId: 'B234567',
    imei: '866088073468440',
    timestamp: 1739647646000,
    temperature: 4.75,
    humidity: 54.8,
    light: 0,
    accelerometer: { x: 0.094, y: -0.188, z: 0.984, magnitude: 1.008 },
    latitude: 35.2271,
    longitude: -80.8431,
    accuracy: 6,
    category: 'High',
    source: 'GPS',
    address: address('Charlotte, NC 28202, USA', null, 'Charlotte', 'NC', '28202', 'USA'),
    battery: 76,
    dbm: -72,
    wifi: 0,
  }),
};

/** Probe temperature and quality flags each accepted sample must be stored with. */
export const acceptedSampleMetadata: Record<string, { probe: number | null; flags: string[] }> = {
  'Standard Temperature Shipment': { probe: 9.94, flags: [] },
  'GPS Location Shipment': { probe: 3.88, flags: [] },
  'Vaccine Shipment Checkpoint': { probe: null, flags: ['probe_temperature_sentinel'] },
  'Cellular Location Only': { probe: null, flags: ['probe_temperature_sentinel'] },
  'Clinical Supply Shipment': { probe: 6, flags: [] },
  'Minimal Data Payload': { probe: null, flags: [] },
  'Vaccine Shipment Southbound': { probe: 4.63, flags: [] },
};
