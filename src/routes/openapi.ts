import { STATUS_CODES } from 'node:http';

export const SECURITY = [{ apiKey: [] }];

const ERROR_CODES: Record<number, string> = {
  400: 'validation_failed',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'not_replayable',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  429: 'rate_limited',
  503: 'service_unavailable',
};

/** Response schemas for the error bodies the error handler and auth hooks send. */
export function errorSchemas(...statuses: number[]) {
  return Object.fromEntries(
    statuses.map((status) => [
      status,
      {
        description: STATUS_CODES[status],
        type: 'object',
        required: ['error'],
        properties: {
          error: { type: 'string', example: ERROR_CODES[status] },
          message: { type: 'string' },
          retry_after_seconds: { type: 'integer' },
        },
      },
    ]),
  );
}
