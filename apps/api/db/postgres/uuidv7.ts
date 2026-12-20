import { randomBytes } from 'node:crypto';

/**
 * RFC 9562 uuid v7: a 48-bit Unix millisecond timestamp, then random bits, so
 * ids sort by creation time (ids from the same millisecond are in no set order).
 * Generated in the app because Postgres before 18
 * has no `uuidv7()`.
 */
export function uuidv7(): string {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = 0x70 | (b[6] & 0x0f);
  b[8] = 0x80 | (b[8] & 0x3f);
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
