import type { FastifyInstance } from 'fastify';
import { createMarkApiKey, requireApiKey } from '../auth/api-key.js';
import type { Db } from '../db/client.js';
import { findDeviceByImei, findDeviceReadings, findReadingByUuid, findReadings } from '../db/readings.js';
import { webhookRateLimitHook } from '../plugins/rate-limit.js';
import { getJobStatus } from '../queue/job-status.js';
import type { TiveQueue } from '../queue/tive-queue.js';

export interface InspectOptions {
  apiKey: string;
  queue: TiveQueue;
  db: Db;
  valkeyTimeoutMs: number;
}

// Fastify's default Ajv has no formats, so `format: 'uuid'` would be ignored; patterns keep bad input out of queries.
const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const limitQuery = {
  type: 'object',
  properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
} as const;

// fast-json-stringify drops unlisted fields and turns a null scalar into 0 or '' unless the type allows null.
const nullableNumber = { type: ['number', 'null'] };
const nullableString = { type: ['string', 'null'] };
const freeObject = { type: 'object', additionalProperties: true };

const readingSchema = {
  type: 'object',
  properties: {
    uuid: { type: 'string' },
    timestamp: { type: 'integer' },
    temperature: nullableNumber,
    humidity: nullableNumber,
    light_level: nullableNumber,
    accelerometer_x: nullableNumber,
    accelerometer_y: nullableNumber,
    accelerometer_z: nullableNumber,
    accelerometer_magnitude: nullableNumber,
    latitude: nullableNumber,
    longitude: nullableNumber,
    location_accuracy: nullableNumber,
    location_accuracy_category: nullableString,
    location_source: nullableString,
    full_address: nullableString,
    battery_level: nullableNumber,
    cellular_dbm: nullableNumber,
    wifi_access_points: { type: ['integer', 'null'] },
    location: { ...freeObject, type: ['object', 'null'] },
    device: {
      type: 'object',
      properties: {
        uuid: { type: 'string' },
        imei: { type: 'string' },
        name: { type: 'string' },
        provider: { type: 'string' },
        type: { type: 'string' },
        first_seen_at: { type: 'integer' },
        last_seen_at: { type: 'integer' },
      },
    },
    payloads: {
      type: ['object', 'null'],
      properties: {
        tive_payload: { ...freeObject, type: ['object', 'null'] },
        paxafe_sensor: freeObject,
        paxafe_location: freeObject,
      },
    },
  },
};

const readingListSchema = { type: 'object', properties: { readings: { type: 'array', items: readingSchema } } };

const jobStatusSchema = {
  type: 'object',
  required: ['job_id', 'state', 'outcome'],
  properties: {
    job_id: { type: 'string' },
    state: { type: 'string' },
    outcome: nullableString,
    device_uuid: nullableString,
    reading_uuid: nullableString,
    failure_reason: nullableString,
  },
};

const NOT_FOUND = { error: 'not_found' };

export async function inspectRoutes(fastify: FastifyInstance, options: InspectOptions): Promise<void> {
  const { db, queue } = options;
  const onRequest = [createMarkApiKey(options.apiKey), webhookRateLimitHook(fastify), requireApiKey];

  fastify.get<{ Params: { job_id: string } }>(
    '/api/jobs/:job_id',
    {
      onRequest,
      schema: {
        params: {
          type: 'object',
          required: ['job_id'],
          properties: { job_id: { type: 'string', pattern: '^tive-[0-9a-f]{64}$' } },
        },
        response: { 200: jobStatusSchema },
      },
    },
    async (request, reply) => {
      const status = await getJobStatus(queue, request.params.job_id, options.valkeyTimeoutMs);
      return status ?? reply.status(404).send(NOT_FOUND);
    },
  );

  fastify.get<{ Querystring: { limit: number } }>(
    '/api/readings',
    { onRequest, schema: { querystring: limitQuery, response: { 200: readingListSchema } } },
    async (request) => ({ readings: await findReadings(db, { limit: request.query.limit }) }),
  );

  fastify.get<{ Params: { uuid: string } }>(
    '/api/readings/:uuid',
    {
      onRequest,
      schema: {
        params: { type: 'object', required: ['uuid'], properties: { uuid: { type: 'string', pattern: UUID_PATTERN } } },
        response: { 200: readingSchema },
      },
    },
    async (request, reply) => (await findReadingByUuid(db, request.params.uuid)) ?? reply.status(404).send(NOT_FOUND),
  );

  fastify.get<{ Params: { imei: string }; Querystring: { limit: number } }>(
    '/api/devices/:imei/readings',
    {
      onRequest,
      schema: {
        params: { type: 'object', required: ['imei'], properties: { imei: { type: 'string', pattern: '^[0-9]{15}$' } } },
        querystring: limitQuery,
        response: { 200: readingListSchema },
      },
    },
    async (request, reply) => {
      const device = await findDeviceByImei(db, request.params.imei);
      if (!device) return reply.status(404).send(NOT_FOUND);
      return { readings: await findDeviceReadings(db, device.id, request.query.limit) };
    },
  );
}
