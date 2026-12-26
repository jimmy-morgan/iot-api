import { createAjv, INDEXED_TEXT, loadSchema, LOCATION_ACCURACY_METERS, STORABLE_TEXT, WIFI_ACCESS_POINT_COUNT } from './ajv.js';

const sensorSchema = loadSchema('px-sensor-schema.json');
const locationSchema = loadSchema('px-location-schema.json');

const deviceText = { device_id: { ...STORABLE_TEXT, ...INDEXED_TEXT }, device_imei: STORABLE_TEXT };

const sensorAjv = createAjv(sensorSchema);
sensorAjv.addSchema(sensorSchema, 'px-sensor');

const locationAjv = createAjv(locationSchema);
locationAjv.addSchema(locationSchema, 'px-location');

const addressText = Object.fromEntries(
  ['street', 'locality', 'state', 'country', 'postal_code', 'full_address'].map((field) => [field, STORABLE_TEXT]),
);

export const validateSensor = sensorAjv.compile({ allOf: [{ $ref: 'px-sensor' }, { properties: deviceText }] });
export const validateLocation = locationAjv.compile({
  allOf: [
    { $ref: 'px-location' },
    {
      properties: {
        ...deviceText,
        address: { properties: addressText },
        wifi_access_points: WIFI_ACCESS_POINT_COUNT,
        location_accuracy: LOCATION_ACCURACY_METERS,
      },
    },
  ],
});
