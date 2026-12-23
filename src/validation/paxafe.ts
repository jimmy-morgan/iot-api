import { createAjv, loadSchema } from './ajv.js';
import { widenToNumber } from './widen.js';

const sensorSchema = loadSchema('px-sensor-schema.json');

// Accuracy and battery readings are stored as received, fractions included.
const locationSchema = [['location_accuracy'], ['battery_level']].reduce(
  widenToNumber,
  loadSchema('px-location-schema.json'),
);

export const validateSensor = createAjv(sensorSchema).compile(sensorSchema);
export const validateLocation = createAjv(locationSchema).compile(locationSchema);
