import { describe, expect, it } from 'vitest';
import { assertTestDatabase } from '../integration/global-setup.js';

describe('assertTestDatabase', () => {
  it.each([
    ['unset', { POSTGRES_DB: 'iot' }],
    ['empty', { POSTGRES_DB: 'iot', POSTGRES_TEST_DB: '' }],
    ['equal to POSTGRES_DB', { POSTGRES_DB: 'iot', POSTGRES_TEST_DB: 'iot' }],
  ])('refuses a POSTGRES_TEST_DB that is %s', (_name, env) => {
    expect(() => assertTestDatabase(env)).toThrow('POSTGRES_TEST_DB');
  });

  it('passes a distinct test database', () => {
    expect(assertTestDatabase({ POSTGRES_DB: 'iot', POSTGRES_TEST_DB: 'iot_test' })).toBe('iot_test');
  });
});
