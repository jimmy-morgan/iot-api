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
  it('pulls the IMEI and timestamp out of an object body and hashes what was received', () => {
    const body = { DeviceId: '863257063350583', EntryTimeEpoch: 1739561246, Temperature: { Celsius: '10.5' } };
    expect(quarantineRow({ stage: 'validation', reason: '/EntryTimeEpoch must be >= 1000000000000', body })).toEqual({
      stage: 'validation',
      reason: '/EntryTimeEpoch must be >= 1000000000000',
      bodySha256: sha256(JSON.stringify(body)).toString('hex'),
      bodyAltered: null,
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

describe('storableQuarantine', () => {
  it('makes a body too deep to serialize safe before it is queued, and marks it truncated', async () => {
    const { storableQuarantine } = await import('../../src/db/quarantine.js');
    const deep = JSON.parse(`{"DeviceId":"1","Extra":${'['.repeat(100_000)}${']'.repeat(100_000)}}`) as object;
    expect(() => JSON.stringify(deep)).toThrow(RangeError);
    const kept = storableQuarantine({ stage: 'validation', reason: 'x', body: deep });
    expect(() => JSON.stringify(kept)).not.toThrow();
    expect(kept.body).toMatchObject({ DeviceId: '1', _truncated: expect.stringContaining('64 levels') });
    expect(kept.altered).toBe('truncated');
    const deeper = JSON.parse(`{"DeviceId":"1","Extra":${'['.repeat(100_001)}${']'.repeat(100_001)}}`) as object;
    expect(storableQuarantine({ stage: 'validation', reason: 'x', body: deeper }).bodySha256).not.toBe(kept.bodySha256);
  });

  it('fingerprints what was received, so bodies that differ only in what was cleaned stay apart', async () => {
    const { storableQuarantine } = await import('../../src/db/quarantine.js');
    const nul = storableQuarantine({ stage: 'validation', reason: 'x', body: { EntityName: 'a\u0000b' } });
    const surrogate = storableQuarantine({ stage: 'validation', reason: 'x', body: { EntityName: 'a\ud800b' } });
    expect(nul.body).toEqual(surrogate.body);
    expect(nul.bodySha256).not.toBe(surrogate.bodySha256);
    expect([nul.altered, surrogate.altered]).toEqual(['sanitized', 'sanitized']);
    const clean = storableQuarantine({ stage: 'validation', reason: 'x', body: { EntityName: 'ab' } });
    expect(clean.altered).toBeNull();
    expect(clean.bodySha256).toBe(sha256(JSON.stringify({ EntityName: 'ab' })).toString('hex'));
  });

  it('keeps a fingerprint computed before the body was queued', async () => {
    const { storableQuarantine, quarantineRow } = await import('../../src/db/quarantine.js');
    const queued = storableQuarantine({ stage: 'validation', reason: 'x', body: { EntityName: 'a\u0000b' } });
    const row = quarantineRow(JSON.parse(JSON.stringify(queued)));
    expect(row).toMatchObject({ bodySha256: queued.bodySha256, bodyAltered: 'sanitized' });
  });
});
