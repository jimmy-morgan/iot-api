import { createAjv, INDEXED_TEXT, loadSchema, STORABLE_TEXT, WIFI_ACCESS_POINT_COUNT, type JsonSchema } from './ajv.js';

const vendorSchema = loadSchema('tive-incoming-schema.json');

// Tive declares Battery.Percentage an integer, but a fractional reading still carries a valid temperature,
// so it is accepted here and rounded to the PAXAFE integer in the transform instead of being rejected.
function acceptFractionalBattery(schema: JsonSchema): JsonSchema {
  const patched = structuredClone(schema);
  patched.properties.Battery.properties.Percentage.type = ['number', 'null'];
  return patched;
}

const patchedSchema = acceptFractionalBattery(vendorSchema);

const overlay = {
  type: 'object',
  required: ['DeviceId', 'DeviceName', 'EntryTimeEpoch', 'Location'],
  properties: {
    DeviceId: { type: 'string', minLength: 1, ...STORABLE_TEXT },
    DeviceName: { type: 'string', minLength: 1, ...STORABLE_TEXT, ...INDEXED_TEXT },
    EntryTimeEpoch: { type: 'integer', minimum: 1_000_000_000_000, maximum: Number.MAX_SAFE_INTEGER },
    AccountId: { maximum: Number.MAX_SAFE_INTEGER },
    ShipmentId: { type: ['string', 'null'], ...STORABLE_TEXT },
    Shipment: { properties: { Id: { type: ['string', 'null'], ...STORABLE_TEXT } } },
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

/** The same rules without the `$ref`, for the OpenAPI document. */
export const tiveDocSchema = {
  allOf: [Object.fromEntries(Object.entries(patchedSchema).filter(([key]) => key !== '$schema')), overlay],
};

export const validateTive = ajv.compile(tiveBodySchema);
