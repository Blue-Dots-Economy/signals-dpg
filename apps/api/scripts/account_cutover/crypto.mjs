/**
 * The Signals PII crypto, copied so the migrate step needs no workspace build.
 * Each function must produce exactly what signals-dpg's packages/auth
 * produces; scripts/__tests__/account_cutover_crypto.test.mjs pins the same values Signals pins.
 */

import { createCipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

const E164 = /^\+[1-9]\d{9,14}$/;

/** SIGNALS_PII_KEY: base64 of 32 bytes. */
export function parsePiiKey(raw) {
  if (!raw) throw new Error('SIGNALS_PII_KEY is not set');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('SIGNALS_PII_KEY must decode to 32 bytes');
  return key;
}

/** packages/auth encryptPiiBlob: `v1:` + base64(iv | ciphertext | tag), AES-256-GCM. */
export function encryptPii(plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64')}`;
}

const subkeys = new WeakMap();
function lookupKey(key) {
  let sub = subkeys.get(key);
  if (!sub) {
    sub = Buffer.from(hkdfSync('sha256', key, '', 'contact-lookup:v1', 32));
    subkeys.set(key, sub);
  }
  return sub;
}

const hmac = (kind, value, key) =>
  createHmac('sha256', lookupKey(key)).update(`${kind}:${value}`).digest('hex');

/** packages/auth phoneLookupHash. */
export function phoneLookupHash(e164, key) {
  if (!E164.test(e164)) throw new Error('phone is not E.164');
  return hmac('phone', e164, key);
}

/** packages/auth emailLookupHash. */
export function emailLookupHash(email, key) {
  const normalised = email.trim().toLowerCase();
  if (normalised === '') throw new Error('email is empty');
  return hmac('email', normalised, key);
}

/** RFC 9562 uuid v7, as apps/api/db/postgres/uuidv7.ts. */
export function uuidv7() {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = 0x70 | (b[6] & 0x0f);
  b[8] = 0x80 | (b[8] & 0x3f);
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
