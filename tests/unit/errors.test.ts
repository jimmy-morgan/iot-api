import Fastify from 'fastify';
import { MaxRetriesPerRequestError, ReplyError } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { errorHandler, isPostgresUnavailable, isValkeyUnavailable, RateLimitedError } from '../../src/lib/errors.js';

function socketError(code: string) {
  return Object.assign(new Error(`connect ${code}`), { code });
}

describe('isValkeyUnavailable', () => {
  it.each([
    ['max retries', new MaxRetriesPerRequestError(1)],
    ['closed connection', new Error('Connection is closed.')],
    ['command timeout', new Error('Command timed out')],
    ['offline queue', new Error("Stream isn't writeable and enableOfflineQueue options is false")],
    ...['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'].map(
      (code) => [code, socketError(code)] as [string, Error],
    ),
    ['OOM reply', new ReplyError("OOM command not allowed when used memory > 'maxmemory'.")],
    ['LOADING reply', new ReplyError('LOADING Redis is loading the dataset in memory')],
  ])('is true for %s', (_name, err) => {
    expect(isValkeyUnavailable(err)).toBe(true);
  });

  it.each([
    ['TypeError', new TypeError('x is not a function')],
    ['plain error', new Error('boom')],
    ['non-error', 'Connection is closed.'],
  ])('is false for %s', (_name, err) => {
    expect(isValkeyUnavailable(err)).toBe(false);
  });
});

describe('isPostgresUnavailable', () => {
  const pgError = (code: string) => Object.assign(new Error(`pg ${code}`), { code });

  it.each([
    ['ECONNREFUSED', socketError('ECONNREFUSED')],
    ['SQLSTATE 08006', pgError('08006')],
    ...['57P01', '57P02', '57P03', '53300'].map((code) => [`SQLSTATE ${code}`, pgError(code)] as [string, Error]),
    ['connect timeout', new Error('timeout exceeded when trying to connect')],
    ['lost connection', new Error('Connection terminated unexpectedly')],
    ['connection timeout', new Error('Connection terminated due to connection timeout')],
    ['ended pool', new Error('Cannot use a pool after calling end on the pool')],
  ])('is true for %s, bare or wrapped by Drizzle', (_name, err) => {
    expect(isPostgresUnavailable(err)).toBe(true);
    expect(isPostgresUnavailable(new DrizzleQueryError('select ...', [], err))).toBe(true);
  });

  it.each([
    ['TypeError', new TypeError('x is not a function')],
    ['undefined table', pgError('42P01')],
    ['unique violation', pgError('23505')],
    ['non-error', 'Connection terminated unexpectedly'],
  ])('is false for %s, bare or wrapped by Drizzle', (_name, err) => {
    expect(isPostgresUnavailable(err)).toBe(false);
    expect(isPostgresUnavailable(new DrizzleQueryError('select ...', [], err as Error))).toBe(false);
  });
});

describe('errorHandler', () => {
  async function respondWith(err: unknown, headers: Record<string, string> = {}) {
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    app.get('/', async (_request, reply) => {
      reply.headers(headers);
      throw err;
    });
    return app.inject({ method: 'GET', url: '/' });
  }

  it('sends a rate-limit error as 429 with the exact body and keeps existing headers', async () => {
    const response = await respondWith(new RateLimitedError(429, 30), { 'retry-after': '30', 'x-ratelimit-limit': '100' });
    expect(response.statusCode).toBe(429);
    expect(response.json()).toEqual({ error: 'rate_limited', retry_after_seconds: 30 });
    expect(response.headers['retry-after']).toBe('30');
    expect(response.headers['x-ratelimit-limit']).toBe('100');
  });

  it('keeps the status of other client errors', async () => {
    const response = await respondWith(Object.assign(new Error('nope'), { statusCode: 401 }), {
      'www-authenticate': 'Basic realm="x"',
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'unauthorized' });
    expect(response.headers['www-authenticate']).toBe('Basic realm="x"');
  });

  it('sends an error object without a statusCode as a 500', async () => {
    const response = await respondWith({ error: 'rate_limited' });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
  });
});

describe('loggableError', () => {
  it('keeps only the type and SQLSTATE of a database error, whose message holds bound parameters', async () => {
    const { loggableError } = await import('../../src/lib/errors.js');
    class DrizzleQueryError extends Error {
      query = 'insert into readings ...';
      params = ['SHIP-SECRET', 40.8];
    }
    const err = Object.assign(new DrizzleQueryError('Failed query: insert ... params: SHIP-SECRET,40.8'), {
      cause: Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
    });
    expect(loggableError(err)).toEqual({ type: 'DrizzleQueryError', code: '57014' });
    expect(loggableError(Object.assign(new Error('value too long'), { code: '22001' }))).toEqual({ type: 'Error', code: '22001' });
  });

  it('keeps the message and stack of any other error', async () => {
    const { loggableError } = await import('../../src/lib/errors.js');
    expect(loggableError(new TypeError('boom'))).toMatchObject({ type: 'TypeError', message: 'boom', stack: expect.any(String) });
    expect(loggableError(Object.assign(new Error('socket'), { code: 'ECONNREFUSED' }))).toMatchObject({ message: 'socket', code: 'ECONNREFUSED' });
  });
});
