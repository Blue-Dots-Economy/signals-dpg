import { createHmac, hkdfSync } from 'node:crypto';
import { getPiiKey } from '@dpg/auth';

let refKey: Buffer | undefined;

function userRefKey(): Buffer {
  // A key of its own, derived from SIGNALS_PII_KEY, so the reference cannot be
  // matched against any other keyed hash of the same value.
  refKey ??= Buffer.from(hkdfSync('sha256', getPiiKey(), Buffer.alloc(0), 'exchange-user-ref', 32));
  return refKey;
}

/**
 * The id another exchange sees for one of this exchange's users: stable for
 * the user, not reversible without this exchange's key, and never the user id.
 */
export function userRef(userId: string): string {
  return createHmac('sha256', userRefKey()).update(userId).digest('base64url');
}
