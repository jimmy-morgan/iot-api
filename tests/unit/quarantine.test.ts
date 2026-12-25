import { describe, expect, it } from 'vitest';
import { quarantineRow, stripNul } from '../../src/db/quarantine.js';
import { sha256 } from '../../src/lib/crypto.js';

describe('stripNul', () => {
  it('replaces U+0000 in strings and keys at any depth', () => {
    expect(stripNul({ 'a\0': ['x\0y', { b: 'c\0' }], n: 1, z: null })).toEqual({
      'a\uFFFD': ['x\uFFFDy', { b: 'c\uFFFD' }],
      n: 1,
      z: null,
    });
  });
});

describe('quarantineRow', () => {
  it('pulls the IMEI and timestamp out of an object body and hashes what is stored', () => {
    const body = { DeviceId: '863257063350583', EntryTimeEpoch: 1739561246, Temperature: { Celsius: '10.5' } };
    expect(quarantineRow({ stage: 'validation', reason: '/EntryTimeEpoch must be >= 1000000000000', body })).toEqual({
      stage: 'validation',
      reason: '/EntryTimeEpoch must be >= 1000000000000',
      bodySha256: sha256(JSON.stringify(body)).toString('hex'),
      deviceImei: '863257063350583',
      entryTimeEpoch: 1739561246,
      body,
    });
  });

  it.each([
    ['an array', [{ DeviceId: '1' }]],
    ['a string', 'not an object'],
    ['null', null],
    ['a numeric DeviceId and fractional epoch', { DeviceId: 863257063350583, EntryTimeEpoch: 1.5 }],
  ])('stores %s with no IMEI or timestamp', (_name, body) => {
    expect(quarantineRow({ stage: 'validation', reason: 'r', body })).toMatchObject({
      deviceImei: null,
      entryTimeEpoch: null,
      body,
    });
  });

  it('makes a body with U+0000 storable and bounds the reason', () => {
    const row = quarantineRow({ stage: 'validation', reason: `bad\0${'x'.repeat(5000)}`, body: { DeviceId: 'A\0' } });
    expect(row.body).toEqual({ DeviceId: 'A\uFFFD' });
    expect(row.deviceImei).toBe('A\uFFFD');
    expect(row.reason).toHaveLength(2000);
    expect(row.reason.startsWith('bad\uFFFD')).toBe(true);
  });

  it('hashes equal bodies equally, so a redelivery bumps one row', () => {
    const one = quarantineRow({ stage: 'validation', reason: 'a', body: { DeviceId: 'x', n: 1 } });
    const two = quarantineRow({ stage: 'validation', reason: 'b', body: { DeviceId: 'x', n: 1 } });
    expect(one.bodySha256).toBe(two.bodySha256);
  });
});
