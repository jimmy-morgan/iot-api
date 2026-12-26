import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv, type AnySchemaObject } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';

// ajv-formats ships CommonJS with a default export that TypeScript sees one level deep under nodenext.
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;

export type JsonSchema = AnySchemaObject;

// wifi_access_points and location_accuracy are PostgreSQL integer columns; a value outside them could never be stored.
export const PG_INTEGER_MAX = 2_147_483_647;
export const WIFI_ACCESS_POINT_COUNT = { minimum: 0, maximum: PG_INTEGER_MAX } as const;
export const LOCATION_ACCURACY_METERS = { minimum: 0, maximum: PG_INTEGER_MAX } as const;

// PostgreSQL text columns reject U+0000, so a string holding one could never be stored.
export const STORABLE_TEXT = { pattern: '^[^\\u0000]*$' } as const;

// device_id is a B-tree key, and an entry over about 2.7 kB can't be indexed. maxLength counts code points,
// so 255 of them stay within 1020 bytes of UTF-8 whatever the script.
export const INDEXED_TEXT = { maxLength: 255 } as const;

export function loadSchema(file: string): JsonSchema {
  const path = fileURLToPath(new URL(`../../schemas/${file}`, import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8')) as JsonSchema;
}

export function createAjv(vendorSchema: JsonSchema): Ajv {
  const options = {
    coerceTypes: false,
    useDefaults: false,
    removeAdditional: false,
    allErrors: false,
    allowUnionTypes: true,
    // The overlays add constraints to fields the vendor schema types in the same allOf, without repeating `type`.
    strictTypes: false,
  } as const;
  const ajv = String(vendorSchema.$schema ?? '').includes('2020-12') ? new Ajv2020(options) : new Ajv(options);
  addFormats(ajv);
  // Vendor schemas annotate fields with `example` and declare an `int64` format Ajv does not ship.
  ajv.addKeyword('example');
  ajv.addFormat('int64', true);
  return ajv;
}
