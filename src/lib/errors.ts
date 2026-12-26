import { STATUS_CODES } from 'node:http';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { MaxRetriesPerRequestError, ReplyError } from 'ioredis';

export class ServiceUnavailableError extends Error {
  readonly statusCode = 503;
  constructor(options?: ErrorOptions) {
    super('Service unavailable', options);
    this.name = 'ServiceUnavailableError';
  }
}

export class RateLimitedError extends Error {
  constructor(
    readonly statusCode: number,
    readonly retryAfterSeconds: number,
  ) {
    super('Rate limit exceeded');
    this.name = 'RateLimitedError';
  }
}

const VALKEY_UNAVAILABLE_MESSAGES = [
  'Connection is closed',
  'Command timed out',
  "Stream isn't writeable and enableOfflineQueue options is false",
];

const SOCKET_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);

export function isValkeyUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof MaxRetriesPerRequestError || err instanceof ReplyError) return true;
  const { code } = err as { code?: unknown };
  if (typeof code === 'string' && SOCKET_ERROR_CODES.has(code)) return true;
  return VALKEY_UNAVAILABLE_MESSAGES.some((message) => err.message.startsWith(message));
}

const POSTGRES_UNAVAILABLE_MESSAGES = [
  'timeout exceeded when trying to connect',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
  'Cannot use a pool after calling end on the pool',
];

// Admin or crash shutdown, cannot connect now, too many connections; class 08 is connection exceptions.
const POSTGRES_UNAVAILABLE_SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300']);

function isPostgresUnavailableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { code } = err as { code?: unknown };
  if (typeof code === 'string') {
    if (SOCKET_ERROR_CODES.has(code) || code.startsWith('08') || POSTGRES_UNAVAILABLE_SQLSTATES.has(code)) return true;
  }
  return POSTGRES_UNAVAILABLE_MESSAGES.some((message) => err.message.startsWith(message));
}

/** True when PostgreSQL can't be reached; Drizzle wraps driver errors with the pg error as `cause`. */
export function isPostgresUnavailable(err: unknown): boolean {
  return isPostgresUnavailableError(err) || isPostgresUnavailableError((err as { cause?: unknown } | null)?.cause);
}

const VALIDATION_CODES = new Set(['FST_ERR_CTP_INVALID_JSON_BODY', 'FST_ERR_CTP_EMPTY_JSON_BODY']);
const MEDIA_TYPE_CODES = new Set(['FST_ERR_CTP_INVALID_MEDIA_TYPE', 'FST_ERR_CTP_EMPTY_TYPE']);

function errorName(status: number): string {
  return (STATUS_CODES[status] ?? 'error').toLowerCase().replace(/\W+/g, '_');
}

export function errorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof ServiceUnavailableError) {
    request.log.error({ err: loggableError(error) }, 'service unavailable');
    return reply.status(503).send({ error: 'service_unavailable' });
  }
  if (error.validation || VALIDATION_CODES.has(error.code)) {
    return reply.status(400).send({ error: 'validation_failed', message: error.message });
  }
  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    return reply.status(413).send({ error: 'payload_too_large' });
  }
  if (MEDIA_TYPE_CODES.has(error.code)) {
    return reply.status(415).send({ error: 'unsupported_media_type' });
  }
  if (error instanceof RateLimitedError) {
    return reply
      .status(error.statusCode)
      .send({ error: 'rate_limited', retry_after_seconds: error.retryAfterSeconds });
  }
  const status = error.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply.status(status).send({ error: errorName(status) });
  }
  request.log.error({ err: loggableError(error) }, 'unhandled error');
  return reply.status(500).send({ error: 'internal_error' });
}

/**
 * What may be logged of an error. A Drizzle query error's message holds the SQL and its bound parameters, which are
 * payload contents (shipments, locations), so a database error is logged by its type and SQLSTATE only.
 */
export function loggableError(err: unknown): Record<string, unknown> {
  if (typeof err !== 'object' || err === null) return { message: String(err) };
  const cause = (err as { cause?: unknown }).cause;
  const pg = typeof cause === 'object' && cause !== null && 'code' in cause ? cause : err;
  const code = (pg as { code?: unknown }).code;
  const fromDatabase = 'query' in err || 'params' in err || (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code));
  const type = (err as { constructor?: { name?: string } }).constructor?.name ?? 'Error';
  if (fromDatabase) return { type, ...(typeof code === 'string' ? { code } : {}) };
  const { message, stack } = err as { message?: unknown; stack?: unknown };
  return { type, message, stack, ...(typeof code === 'string' ? { code } : {}) };
}
