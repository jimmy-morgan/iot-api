import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { loggerOptions } from '../../src/lib/logger.js';

describe('logger', () => {
  it('redacts the API key and authorization headers', () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    pino(loggerOptions('info'), stream).info({
      req: { headers: { 'x-api-key': 'secret-key', authorization: 'Basic c2VjcmV0', host: 'api' } },
    });
    const logged = JSON.parse(lines[0]!);
    expect(logged.req.headers).toEqual({ 'x-api-key': '[REDACTED]', authorization: '[REDACTED]', host: 'api' });
    expect(lines[0]).not.toContain('secret');
  });
});
