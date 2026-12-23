import { createHash, timingSafeEqual } from 'node:crypto';

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function digestEquals(a: Buffer, b: Buffer): boolean {
  return timingSafeEqual(a, b);
}
