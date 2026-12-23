import { createHmac, hkdfSync } from 'node:crypto';
import { PiiCryptoError } from './pii_crypto';
import { getPiiKey } from './pii_key';

const E164 = /^\+[1-9]\d{9,14}$/;
const LOOKUP_INFO = 'contact-lookup:v1';

let derived: { from: Buffer; key: Buffer } | null = null;

// A subkey keeps lookup hashes independent of the encryption key's use.
function lookupKey(): Buffer {
  const pii = getPiiKey();
  if (derived?.from !== pii) {
    derived = { from: pii, key: Buffer.from(hkdfSync('sha256', pii, '', LOOKUP_INFO, 32)) };
  }
  return derived.key;
}

// The kind prefix keeps hashes of the same text for different kinds apart.
const hmac = (kind: 'phone' | 'email' | 'child_label', value: string): string =>
  createHmac('sha256', lookupKey()).update(`${kind}:${value}`).digest('hex');

/** Whether `phoneLookupHash` accepts this phone (10 to 15 digits after the plus). */
export const isLookupPhone = (e164: string): boolean => E164.test(e164);

/**
 * Keyed hash used to find a contact by phone. Never log the input.
 *
 * @throws {PiiCryptoError} `INVALID_INPUT` unless the phone is E.164; `KEY_MISSING` without a PII key.
 */
export function phoneLookupHash(e164: string): string {
  if (!E164.test(e164)) {
    throw new PiiCryptoError('INVALID_INPUT', 'phone must be E.164');
  }
  return hmac('phone', e164);
}

/**
 * Keyed hash used to find a contact by email, after lowercasing and trimming.
 *
 * @throws {PiiCryptoError} `INVALID_INPUT` on an empty email; `KEY_MISSING` without a PII key.
 */
export function emailLookupHash(email: string): string {
  const normalised = email.trim().toLowerCase();
  if (normalised === '') {
    throw new PiiCryptoError('INVALID_INPUT', 'email must not be empty');
  }
  return hmac('email', normalised);
}

/**
 * Keyed hash of a child's name on a sign-in identity, after trimming and
 * case-folding, so two children on one phone cannot share a name.
 *
 * @throws {PiiCryptoError} `INVALID_INPUT` on an empty name; `KEY_MISSING` without a PII key.
 */
export function childLabelHash(name: string): string {
  const normalised = name.trim().toLowerCase();
  if (normalised === '') {
    throw new PiiCryptoError('INVALID_INPUT', 'name must not be empty');
  }
  return hmac('child_label', normalised);
}
