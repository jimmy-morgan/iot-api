import { createAjv, INDEXED_TEXT, loadSchema, STORABLE_TEXT, WIFI_ACCESS_POINT_COUNT } from './ajv.js';
import { widenToNumber } from './widen.js';

const sensorSchema = loadSchema('px-sensor-schema.json');

// Accuracy and battery readings are stored as received, fractions included.
const locationSchema = [['location_accuracy'], ['battery_level']].reduce(
  widenToNumber,
  loadSchema('px-location-schema.json'),
);

const deviceText = { device_id: { ...STORABLE_TEXT, ...INDEXED_TEXT }, device_imei: STORABLE_TEXT };

const sensorAjv = createAjv(sensorSchema);
sensorAjv.addSchema(sensorSchema, 'px-sensor');

const locationAjv = createAjv(locationSchema);
locationAjv.addSchema(locationSchema, 'px-location');

export const validateSensor = sensorAjv.compile({ allOf: [{ $ref: 'px-sensor' }, { properties: deviceText }] });
export const validateLocation = locationAjv.compile({
  allOf: [
    { $ref: 'px-location' },
    {
      properties: {
        ...deviceText,
        address: { properties: { full_address: STORABLE_TEXT } },
        wifi_access_points: WIFI_ACCESS_POINT_COUNT,
      },
    },
  ],
});
