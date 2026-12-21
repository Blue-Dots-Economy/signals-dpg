import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { test } from 'vitest';
import { emailLookupHash, encryptPii, parsePiiKey, phoneLookupHash, uuidv7 } from '../account_cutover/crypto.mjs';

const key = Buffer.alloc(32, 0x5c);

// The same values signals-dpg pins in packages/auth/src/__tests__/contact_lookup.test.ts.
// If these drift, the backfilled hashes would never match a sign-in.
test('lookup hashes match the values Signals pins', () => {
  assert.equal(
    phoneLookupHash('+919876543210', key),
    'f4ef8d724254f387711bb68dada20c705536df6ad58c6bfaf24416401b926bfe',
  );
  assert.equal(
    emailLookupHash('a@b.org', key),
    '697fc92c2375f2de6ca1d8d487bda21d61ac4aae604abcb11bb52349915b0d3e',
  );
});

test('email hash ignores case and surrounding spaces', () => {
  assert.equal(emailLookupHash('  A@B.org ', key), emailLookupHash('a@b.org', key));
});

test('refuses a phone that is not E.164 and an empty email', () => {
  assert.throws(() => phoneLookupHash('9876543210', key), /E\.164/);
  assert.throws(() => emailLookupHash('   ', key), /empty/);
});

test('encrypts in the Signals v1 format (AES-256-GCM, iv|ct|tag, base64)', () => {
  const blob = encryptPii('Asha', key);
  assert.match(blob, /^v1:/);
  const raw = Buffer.from(blob.slice(3), 'base64');
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(raw.length - 16));
  assert.equal(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString(), 'Asha');
});

test('parsePiiKey wants base64 of exactly 32 bytes', () => {
  assert.equal(parsePiiKey(key.toString('base64')).length, 32);
  assert.throws(() => parsePiiKey(undefined), /SIGNALS_PII_KEY/);
  assert.throws(() => parsePiiKey(Buffer.alloc(16).toString('base64')), /32 bytes/);
});

test('uuidv7 has version 7, the RFC variant and the current millisecond', () => {
  const before = Date.now();
  const id = uuidv7();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const ms = parseInt(id.replaceAll('-', '').slice(0, 12), 16);
  assert.ok(ms >= before && ms <= Date.now());
});
