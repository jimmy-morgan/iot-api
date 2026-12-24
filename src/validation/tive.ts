import { createAjv, INDEXED_TEXT, loadSchema, STORABLE_TEXT, WIFI_ACCESS_POINT_COUNT } from './ajv.js';
import { widenToNumber } from './widen.js';

const vendorSchema = loadSchema('tive-incoming-schema.json');

// Accuracy and battery readings are stored as received, fractions included.
const patchedSchema = [
  ['Location', 'Accuracy', 'Meters'],
  ['Battery', 'Percentage'],
].reduce(widenToNumber, vendorSchema);

const overlay = {
  type: 'object',
  required: ['DeviceId', 'DeviceName', 'EntryTimeEpoch', 'Location'],
  properties: {
    DeviceId: { type: 'string', minLength: 1, ...STORABLE_TEXT },
    DeviceName: { type: 'string', minLength: 1, ...STORABLE_TEXT, ...INDEXED_TEXT },
    EntryTimeEpoch: { type: 'integer', minimum: 1_000_000_000_000, maximum: Number.MAX_SAFE_INTEGER },
    Location: {
      type: 'object',
      required: ['Latitude', 'Longitude'],
      properties: {
        Latitude: { type: 'number', minimum: -90, maximum: 90 },
        Longitude: { type: 'number', minimum: -180, maximum: 180 },
        FormattedAddress: { type: ['string', 'null'], ...STORABLE_TEXT },
        WifiAccessPointUsedCount: { type: ['integer', 'null'], ...WIFI_ACCESS_POINT_COUNT },
      },
    },
  },
};

const ajv = createAjv(vendorSchema);
ajv.addSchema(patchedSchema, 'tive-incoming');

export const tiveBodySchema = { allOf: [{ $ref: 'tive-incoming' }, overlay] };

export const validateTive = ajv.compile(tiveBodySchema);
