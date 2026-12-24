import { describe, expect, it } from 'vitest';
import { widenToNumber } from '../../src/validation/widen.js';

const props = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});

describe('widenToNumber', () => {
  it("widens 'integer' to 'number'", () => {
    const schema = props({ a: { type: 'integer', minimum: 0 } });
    expect(widenToNumber(schema, ['a']).properties.a).toEqual({ type: 'number', minimum: 0 });
    expect(schema.properties.a).toEqual({ type: 'integer', minimum: 0 });
  });

  it('widens a nullable integer array type', () => {
    const schema = props({ a: props({ b: { type: ['integer', 'null'] } }) });
    expect(widenToNumber(schema, ['a', 'b']).properties.a.properties.b.type).toEqual(['number', 'null']);
  });

  it('leaves a number path unchanged', () => {
    const schema = props({ a: { type: ['number', 'null'] } });
    expect(widenToNumber(schema, ['a'])).toEqual(schema);
  });

  it.each(['anyOf', 'oneOf'])('widens a nullable %s union', (key) => {
    const schema = props({ a: { [key]: [{ type: 'null' }, { type: 'integer' }] } });
    expect(widenToNumber(schema, ['a']).properties.a[key]).toEqual([{ type: 'null' }, { type: 'number' }]);
  });

  it('widens through a local $ref without touching other users of the definition', () => {
    const schema = {
      definitions: { reading: props({ value: { type: 'integer' } }), count: { type: 'integer' } },
      ...props({
        a: { $ref: '#/definitions/reading' },
        b: { $ref: '#/definitions/reading' },
        c: props({ n: { $ref: '#/definitions/count' } }),
        d: { $ref: '#/definitions/count' },
      }),
    };
    const widenedA = widenToNumber(schema, ['a', 'value']);
    expect(widenedA.properties.a.properties.value.type).toBe('number');
    expect(widenedA.properties.b).toEqual({ $ref: '#/definitions/reading' });
    expect(widenedA.definitions.reading.properties.value.type).toBe('integer');

    const widenedC = widenToNumber(schema, ['c', 'n']);
    expect(widenedC.properties.c.properties.n.type).toBe('number');
    expect(widenedC.properties.d).toEqual({ $ref: '#/definitions/count' });
    expect(widenedC.definitions.count.type).toBe('integer');
  });

  it('copies a shared intermediate node instead of widening it for every path', () => {
    const schema = {
      definitions: { pair: props({ x: { type: 'integer' }, y: { type: 'integer' } }) },
      ...props({ first: { $ref: '#/definitions/pair' }, second: { $ref: '#/definitions/pair' } }),
    };
    const widened = widenToNumber(schema, ['first', 'x']);
    expect(widened.properties.first.properties).toEqual({ x: { type: 'number' }, y: { type: 'integer' } });
    expect(widened.properties.second).toEqual({ $ref: '#/definitions/pair' });
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ['a missing segment', props({ a: { type: 'integer' } }), ['b']],
    ['a string type', props({ a: { type: 'string' } }), ['a']],
    ['a missing type', props({ a: { minimum: 0 } }), ['a']],
    ['an external $ref', props({ a: { $ref: 'other.json#/x' } }), ['a']],
    [
      'a circular $ref',
      { definitions: { x: { $ref: '#/definitions/y' }, y: { $ref: '#/definitions/x' } }, ...props({ a: { $ref: '#/definitions/x' } }) },
      ['a'],
    ],
    ['an unresolvable $ref', props({ a: { $ref: '#/definitions/nope' } }), ['a']],
    ['a $ref with siblings', { definitions: { n: { type: 'integer' } }, ...props({ a: { $ref: '#/definitions/n', minimum: 0 } }) }, ['a']],
    ['an inlined $id', { definitions: { n: { $id: 'n', type: 'integer' } }, ...props({ a: { $ref: '#/definitions/n' } }) }, ['a']],
    ['allOf', props({ a: { allOf: [{ type: 'integer' }] } }), ['a']],
    ['a complex anyOf', props({ a: { anyOf: [{ type: 'integer' }, { type: 'string' }, { type: 'null' }] } }), ['a']],
    ['an anyOf without a null branch', props({ a: { anyOf: [{ type: 'integer' }, { type: 'string' }] } }), ['a']],
    ['a complex oneOf', props({ a: { oneOf: [{ type: 'null', minimum: 1 }, { type: 'integer' }] } }), ['a']],
  ])('throws, naming the path, for %s', (_name, schema, path) => {
    expect(() => widenToNumber(schema, path)).toThrow(`widenToNumber(${path.join('.')})`);
  });
});
