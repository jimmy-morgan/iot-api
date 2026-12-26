import type { ErrorObject } from 'ajv';
import type { TivePayload } from '../transform/types.js';
import { storableProblem } from './storable.js';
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
    AccountId: { minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    ShipmentId: { type: ['string', 'null'], ...STORABLE_TEXT, ...INDEXED_TEXT },
    Shipment: { properties: { Id: { type: ['string', 'null'], ...STORABLE_TEXT, ...INDEXED_TEXT } } },
    Location: {
      type: 'object',
      required: ['Latitude', 'Longitude'],
      properties: {
        Latitude: { type: 'number', minimum: -90, maximum: 90 },
        Longitude: { type: 'number', minimum: -180, maximum: 180 },
        FormattedAddress: { type: ['string', 'null'], ...STORABLE_TEXT },
        WifiAccessPointUsedCount: { type: ['integer', 'null'], ...WIFI_ACCESS_POINT_COUNT },
        Accuracy: {
          properties: { Meters: { minimum: 0 }, Kilometers: { minimum: 0 }, Miles: { minimum: 0 } },
        },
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

export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;


export type TiveValidator = ((data: unknown) => boolean) & { errors?: ErrorObject[] | null };

// A device whose clock jumped ahead would otherwise move devices.last_seen_at into the future, and no later
// reading could ever update that device's details again.
export function createTiveValidator(now: () => number = Date.now): TiveValidator {
  const validate: TiveValidator = (data) => {
    // First, so neither Ajv nor anything later recurses into a body too deep for the stack.
    const problem = storableProblem(data);
    if (problem) {
      validate.errors = [
        { instancePath: problem.path, schemaPath: '#/storable', keyword: 'storable', params: {}, message: problem.message },
      ];
      return false;
    }
    if (!validateTive(data)) {
      validate.errors = validateTive.errors;
      return false;
    }
    const limit = now() + MAX_FUTURE_SKEW_MS;
    if ((data as TivePayload).EntryTimeEpoch > limit) {
      validate.errors = [
        {
          instancePath: '/EntryTimeEpoch',
          schemaPath: '#/clockSkew',
          keyword: 'clockSkew',
          params: { limit },
          message: 'must not be more than 24 hours ahead of the server clock',
        },
      ];
      return false;
    }
    validate.errors = null;
    return true;
  };
  return validate;
}

/** The schema plus the clock check, for the webhook and replay. */
export const checkTive = createTiveValidator();
