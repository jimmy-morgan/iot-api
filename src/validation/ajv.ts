import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv, type AnySchemaObject } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';

// ajv-formats ships CommonJS with a default export that TypeScript sees one level deep under nodenext.
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;

export type JsonSchema = AnySchemaObject;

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
  } as const;
  const ajv = String(vendorSchema.$schema ?? '').includes('2020-12') ? new Ajv2020(options) : new Ajv(options);
  addFormats(ajv);
  // Vendor schemas annotate fields with `example` and declare an `int64` format Ajv does not ship.
  ajv.addKeyword('example');
  ajv.addFormat('int64', true);
  return ajv;
}
