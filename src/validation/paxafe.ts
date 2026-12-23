import { createAjv, loadSchema, WIFI_ACCESS_POINT_COUNT } from './ajv.js';
import { widenToNumber } from './widen.js';

const sensorSchema = loadSchema('px-sensor-schema.json');

// Accuracy and battery readings are stored as received, fractions included.
const locationSchema = [['location_accuracy'], ['battery_level']].reduce(
  widenToNumber,
  loadSchema('px-location-schema.json'),
);

const locationAjv = createAjv(locationSchema);
locationAjv.addSchema(locationSchema, 'px-location');

export const validateSensor = createAjv(sensorSchema).compile(sensorSchema);
export const validateLocation = locationAjv.compile({
  allOf: [{ $ref: 'px-location' }, { properties: { wifi_access_points: WIFI_ACCESS_POINT_COUNT } }],
});
