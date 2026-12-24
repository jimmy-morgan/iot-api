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
  source: string | null;
  address: string | null;
  battery: number | null;
  dbm: number | null;
  wifi: number | null;
}

function dtos(r: Reading) {
  const common = { device_id: r.deviceId, device_imei: r.imei, timestamp: r.timestamp, provider: 'Tive', type: 'Active' };
  return {
    sensor: {
      ...common,
      temperature: r.temperature,
      humidity: r.humidity,
      light_level: r.light,
      accelerometer: r.accelerometer,
    },
    location: {
      ...common,
      latitude: r.latitude,
      longitude: r.longitude,
      location_accuracy: r.accuracy,
      location_accuracy_category: null,
      location_source: r.source,
      address: { full_address: r.address },
      battery_level: r.battery,
      cellular_dbm: r.dbm,
      wifi_access_points: r.wifi,
    },
  };
}

/** The PAXAFE DTOs each accepted sample must map to, written out from the sample file. */
export const acceptedSampleDtos: Record<string, ReturnType<typeof dtos>> = {
  'Standard Temperature Shipment': dtos({
    deviceId: 'A571992',
    imei: '863257063350583',
    timestamp: 1739215646000,
    temperature: 10.078125,
    humidity: 38.70000076293945,
    light: 0,
    accelerometer: { x: -0.5625, y: -0.4375, z: 0.6875, magnitude: 0.9901862198596787 },
    latitude: 40.810562,
    longitude: -73.879285,
    accuracy: 23,
    source: 'WiFi',
    address: '114 Hunts Point Market, Bronx, NY 10474, USA',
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
    source: 'GPS',
    address: 'San Francisco, CA 94102, USA',
    battery: 82,
    dbm: -75,
    wifi: 0,
  }),
  'Vaccine Shipment Checkpoint': dtos({
    deviceId: 'B234567',
    imei: '866088073468440',
    timestamp: 1739305646000,
    temperature: 4.625,
    humidity: 55,
    light: 0,
    accelerometer: { x: 0.125, y: -0.25, z: 0.976, magnitude: 1.01 },
    latitude: 37.5407,
    longitude: -77.436,
    accuracy: 5,
    source: 'GPS',
    address: 'Richmond, VA 23219, USA',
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
    source: 'Cellular',
    address: 'London, UK',
    battery: 45,
    dbm: -90,
    wifi: 0,
  }),
  'Clinical Supply Shipment': dtos({
    deviceId: 'F678901',
    imei: '866088073468444',
    timestamp: 1739734046000,
    temperature: 6.125,
    humidity: 41,
    light: 3.2,
    accelerometer: { x: -0.063, y: 0.016, z: 0.996, magnitude: 0.998 },
    latitude: 43.0731,
    longitude: -89.4012,
    accuracy: 31,
    source: 'WiFi',
    address: 'Madison, WI 53703, USA',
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
    source: 'GPS',
    address: 'Charlotte, NC 28202, USA',
    battery: 76,
    dbm: -72,
    wifi: 0,
  }),
};
