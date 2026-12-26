import type { FastifyInstance } from 'fastify';
import { createMarkApiKey, requireApiKey } from '../auth/api-key.js';
import type { Db } from '../db/client.js';
import {
  findQuarantined,
  findQuarantinedByUuid,
  markReplayed,
  updateQuarantineReason,
  type QuarantineSummary,
} from '../db/quarantine.js';
import {
  findDeviceByImei,
  findDeviceReadings,
  findReadingByUuid,
  findReadings,
  findShipmentReadings,
} from '../db/readings.js';
import { inspectRateLimitHook } from '../plugins/rate-limit.js';
import { enqueueTivePayload } from '../queue/enqueue.js';
import { getJobStatus } from '../queue/job-status.js';
import type { TiveQueue } from '../queue/tive-queue.js';
import type { TivePayload } from '../transform/types.js';
import { checkTive } from '../validation/tive.js';
import { errorSchemas, SECURITY } from './openapi.js';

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
    account_id: { type: ['integer', 'null'] },
    shipment_id: nullableString,
    temperature: nullableNumber,
    probe_temperature: nullableNumber,
    humidity: nullableNumber,
    light_level: nullableNumber,
    accelerometer_x: nullableNumber,
    accelerometer_y: nullableNumber,
    accelerometer_z: nullableNumber,
    accelerometer_magnitude: nullableNumber,
    latitude: nullableNumber,
    longitude: nullableNumber,
    location_accuracy: { type: ['integer', 'null'] },
    location_accuracy_category: nullableString,
    location_source: nullableString,
    full_address: nullableString,
    battery_level: { type: ['integer', 'null'] },
    cellular_dbm: nullableNumber,
    wifi_access_points: { type: ['integer', 'null'] },
    quality_flags: { type: 'array', items: { type: 'string' } },
    received_at: {
      type: ['string', 'null'],
      format: 'date-time',
      description: 'When the webhook accepted the payload; null for readings stored before it was recorded.',
    },
    created_at: { type: 'string', format: 'date-time', description: 'When the reading was written to the database.' },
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
        tive_payload: { ...freeObject, description: 'Only on GET /api/readings/{uuid}; lists leave it out.' },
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

const nullableDate = { type: ['string', 'null'], format: 'date-time' };

const quarantineSchema = {
  type: 'object',
  properties: {
    uuid: { type: 'string' },
    stage: { type: 'string', enum: ['validation', 'transform', 'conflict', 'dead_letter'] },
    reason: { type: 'string' },
    device_imei: nullableString,
    entry_time_epoch: { type: ['integer', 'null'] },
    receive_count: { type: 'integer' },
    first_received_at: { type: 'string', format: 'date-time' },
    last_received_at: { type: 'string', format: 'date-time' },
    replayed_at: nullableDate,
    replay_job_id: nullableString,
    body_altered: { type: ['string', 'null'], enum: ['sanitized', 'truncated', null] },
    body: {},
  },
};

const uuidParams = {
  type: 'object',
  required: ['uuid'],
  properties: { uuid: { type: 'string', pattern: UUID_PATTERN } },
} as const;

const NOT_FOUND = { error: 'not_found' };

function serializeQuarantine<Row extends QuarantineSummary>(row: Row) {
  return {
    ...row,
    first_received_at: row.first_received_at.toISOString(),
    last_received_at: row.last_received_at.toISOString(),
    replayed_at: row.replayed_at?.toISOString() ?? null,
    body_altered: row.body_altered ?? null,
  };
}

export async function inspectRoutes(fastify: FastifyInstance, options: InspectOptions): Promise<void> {
  const { db, queue } = options;
  const onRequest = [createMarkApiKey(options.apiKey), inspectRateLimitHook(fastify), requireApiKey];
  const common = (tag: string, summary: string) => ({ tags: [tag], summary, security: SECURITY });

  fastify.get<{ Params: { job_id: string } }>(
    '/api/jobs/:job_id',
    {
      onRequest,
      schema: {
        ...common('jobs', 'State and outcome of a webhook job'),
        params: {
          type: 'object',
          required: ['job_id'],
          properties: { job_id: { type: 'string', pattern: '^tive-[0-9a-f]{64}$' } },
        },
        response: { 200: jobStatusSchema, ...errorSchemas(400, 401, 404, 429, 503) },
      },
    },
    async (request, reply) => {
      const status = await getJobStatus(queue, request.params.job_id, options.valkeyTimeoutMs);
      return status ?? reply.status(404).send(NOT_FOUND);
    },
  );

  fastify.get<{ Querystring: { limit: number } }>(
    '/api/readings',
    {
      onRequest,
      schema: {
        ...common('readings', 'Most recently stored readings'),
        querystring: limitQuery,
        response: { 200: readingListSchema, ...errorSchemas(400, 401, 429, 503) },
      },
    },
    async (request) => ({ readings: await findReadings(db, { limit: request.query.limit }) }),
  );

  fastify.get<{ Params: { uuid: string } }>(
    '/api/readings/:uuid',
    {
      onRequest,
      schema: {
        ...common('readings', 'One reading with its device and payloads'),
        params: uuidParams,
        response: { 200: readingSchema, ...errorSchemas(400, 401, 404, 429, 503) },
      },
    },
    async (request, reply) => (await findReadingByUuid(db, request.params.uuid)) ?? reply.status(404).send(NOT_FOUND),
  );

  fastify.get<{ Params: { imei: string }; Querystring: { limit: number } }>(
    '/api/devices/:imei/readings',
    {
      onRequest,
      schema: {
        ...common('readings', "One device's readings, newest first"),
        params: { type: 'object', required: ['imei'], properties: { imei: { type: 'string', pattern: '^[0-9]{15}$' } } },
        querystring: limitQuery,
        response: { 200: readingListSchema, ...errorSchemas(400, 401, 404, 429, 503) },
      },
    },
    async (request, reply) => {
      const device = await findDeviceByImei(db, request.params.imei);
      if (!device) return reply.status(404).send(NOT_FOUND);
      return { readings: await findDeviceReadings(db, device.id, request.query.limit) };
    },
  );

  fastify.get<{ Params: { shipment_id: string }; Querystring: { limit: number } }>(
    '/api/shipments/:shipment_id/readings',
    {
      onRequest,
      schema: {
        ...common('readings', "One shipment's readings across its devices, newest first"),
        params: {
          type: 'object',
          required: ['shipment_id'],
          properties: { shipment_id: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[^\\u0000]*$' } },
        },
        querystring: limitQuery,
        response: { 200: readingListSchema, ...errorSchemas(400, 401, 429, 503) },
      },
    },
    async (request) => ({
      readings: await findShipmentReadings(db, request.params.shipment_id, request.query.limit),
    }),
  );

  fastify.get<{ Querystring: { limit: number } }>(
    '/api/quarantine',
    {
      onRequest,
      schema: {
        ...common('quarantine', 'Rejected payloads, most recently received first'),
        querystring: limitQuery,
        response: {
          200: {
            type: 'object',
            properties: {
              quarantined: {
                type: 'array',
                description: 'Without `body`, which can be up to 1 MB; GET /api/quarantine/{uuid} returns it.',
                items: quarantineSchema,
              },
            },
          },
          ...errorSchemas(400, 401, 429, 503),
        },
      },
    },
    async (request) => ({ quarantined: (await findQuarantined(db, request.query.limit)).map(serializeQuarantine) }),
  );

  fastify.get<{ Params: { uuid: string } }>(
    '/api/quarantine/:uuid',
    {
      onRequest,
      schema: {
        ...common('quarantine', 'One rejected payload'),
        params: uuidParams,
        response: { 200: quarantineSchema, ...errorSchemas(400, 401, 404, 429, 503) },
      },
    },
    async (request, reply) => {
      const row = await findQuarantinedByUuid(db, request.params.uuid);
      return row ? serializeQuarantine(row) : reply.status(404).send(NOT_FOUND);
    },
  );

  fastify.post<{ Params: { uuid: string } }>(
    '/api/quarantine/:uuid/replay',
    {
      onRequest,
      schema: {
        ...common('quarantine', 'Validate a quarantined payload again and queue it if it now passes'),
        description:
          'For payloads rejected under rules that have since changed, or transform failures fixed by a deploy. ' +
          'Conflicts are not replayable: the stored reading wins and the conflicting one stays for review. Neither is a ' +
          'body the quarantine had to alter to store it (`body_altered`): replaying it would store data Tive never sent.',
        params: uuidParams,
        response: {
          202: {
            type: 'object',
            required: ['status', 'job_id'],
            properties: { status: { type: 'string' }, job_id: { type: 'string' } },
          },
          ...errorSchemas(400, 401, 404, 409, 429, 503),
        },
      },
    },
    async (request, reply) => {
      const row = await findQuarantinedByUuid(db, request.params.uuid);
      if (!row) return reply.status(404).send(NOT_FOUND);
      if (row.stage === 'conflict') return reply.status(409).send({ error: 'not_replayable' });
      if (row.body_altered) {
        return reply.status(409).send({
          error: 'body_altered',
          message: `the stored body was ${row.body_altered} to be kept, so it isn't what Tive sent; correct and resend it`,
        });
      }
      if (!checkTive(row.body)) {
        const first = checkTive.errors?.[0];
        const message = first ? `${first.instancePath} ${first.message ?? ''}`.trim() : 'invalid';
        await updateQuarantineReason(db, row.uuid, message);
        return reply.status(400).send({ error: 'validation_failed', message });
      }
      const { jobId } = await enqueueTivePayload(queue, row.body as TivePayload, options.valkeyTimeoutMs);
      await markReplayed(db, row.uuid, jobId);
      return reply.status(202).send({ status: 'accepted', job_id: jobId });
    },
  );
}
