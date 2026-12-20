import assert from 'node:assert/strict';
import { test } from 'vitest';
import { emailLookupHash, phoneLookupHash } from '../account_cutover/crypto.mjs';
import { STRIP_COLUMNS } from '../account_cutover/db.mjs';
import { assertNoEarlierRunIds, planBackfill } from '../account_cutover/plan.mjs';

const key = Buffer.alloc(32, 0x5c);
const KC = '3f1c2a4e-8b7d-4c21-9e0f-5a6b7c8d9e01';
const A = '0a000000-0000-4000-8000-00000000000a';
const B = '0b000000-0000-4000-8000-00000000000b';
const row = (over) => ({ id: KC, name: 'Asha', email: null, phone_number: '+919876543210', is_service: false, ...over });

test('a participant gets a contact, an account and a keycloak identity', () => {
  const { rows, blocked } = planBackfill([row()], key);
  assert.deepEqual(blocked, []);
  const [r] = rows;
  assert.equal(r.subject, KC);
  assert.equal(r.accountType, 'participant');
  assert.match(r.nameEnc, /^v1:/);
  assert.equal(r.contact.phoneHash, phoneLookupHash('+919876543210', key));
  assert.equal(r.contact.emailHash, null);
  assert.equal(r.contact.emailEnc, null);
  assert.notEqual(r.userId, r.contact.id);
});

test('an email-only participant gets a contact with no phone', () => {
  const { rows } = planBackfill([row({ phone_number: null, email: ' A@B.org' })], key);
  assert.equal(rows[0].contact.phoneHash, null);
  assert.equal(rows[0].contact.emailHash, emailLookupHash('a@b.org', key));
});

test('blank phone and email count as missing', () => {
  const { rows, blocked } = planBackfill([row({ phone_number: ' ', email: 'x@y.org ' })], key);
  assert.deepEqual(blocked, []);
  assert.equal(rows[0].contact.phoneEnc, null);
});

test('a service account gets no contact, even with an email on file', () => {
  const { rows } = planBackfill([row({ is_service: true, phone_number: null, email: 'svc@example.org' })], key);
  assert.equal(rows[0].accountType, 'service');
  assert.equal(rows[0].contact, null);
});

test('blocks a participant with no phone and no email, or a phone that is not E.164', () => {
  const { rows, blocked } = planBackfill(
    [row({ id: A, phone_number: null }), row({ id: B, phone_number: '09876543210' })],
    key,
  );
  assert.deepEqual(rows, []);
  assert.deepEqual(blocked, [
    { id: A, reason: 'no_phone_or_email' },
    { id: B, reason: 'phone_not_e164' },
  ]);
});

test('blocks the second of two users whose emails differ only in case', () => {
  const { rows, blocked } = planBackfill(
    [row({ id: A, phone_number: null, email: 'A@b.org' }), row({ id: B, phone_number: null, email: 'a@B.org' })],
    key,
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(blocked, [{ id: B, reason: `email_same_as_${A}` }]);
});

test('an empty name is stored as no name', () => {
  assert.equal(planBackfill([row({ name: '' })], key).rows[0].nameEnc, null);
});

test('blocks a user whose phone or email already has a contact', () => {
  const taken = new Set([emailLookupHash('a@b.org', key), phoneLookupHash('+919800000009', key)]);
  const { rows, blocked } = planBackfill(
    [row({ id: A, phone_number: null, email: 'A@b.org' }), row({ id: B, phone_number: '+919800000009' })],
    key,
    taken,
  );
  assert.deepEqual(rows, []);
  assert.deepEqual(blocked, [
    { id: A, reason: 'email_already_has_contact' },
    { id: B, reason: 'phone_already_has_contact' },
  ]);
});

test("keeps a participant's id as the account id", () => {
  const { rows, blocked } = planBackfill([row()], key);
  assert.deepEqual(blocked, []);
  assert.equal(rows[0].userId, KC);
  assert.equal(rows[0].subject, KC);
});

test('strips usr_ from a service id', () => {
  const { rows, blocked } = planBackfill([row({ id: `usr_${A}`, is_service: true })], key);
  assert.deepEqual(blocked, []);
  assert.equal(rows[0].userId, A);
  assert.equal(rows[0].subject, `usr_${A}`);
});

test('blocks an id that is not a UUID after stripping', () => {
  const { rows, blocked } = planBackfill(
    [
      row({ id: 'usr_pds_seek_1', is_service: true }),
      row({ id: 'purple_dot_seed' }),
      row({ id: KC.toUpperCase() }),
    ],
    key,
  );
  assert.deepEqual(rows, []);
  assert.deepEqual(blocked, [
    { id: 'usr_pds_seek_1', reason: 'id_not_uuid' },
    { id: 'purple_dot_seed', reason: 'id_not_uuid' },
    { id: KC.toUpperCase(), reason: 'id_uuid_upper_case' },
  ]);
});

test('blocks the second of two ids that are the same after stripping', () => {
  const { rows, blocked } = planBackfill(
    [row({ id: A, is_service: true }), row({ id: `usr_${A}`, is_service: true })],
    key,
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(blocked, [{ id: `usr_${A}`, reason: `id_same_as_${A}` }]);
});

test('refuses accounts an earlier run gave new ids', () => {
  assert.doesNotThrow(() => assertNoEarlierRunIds(0));
  assert.throws(
    () => assertNoEarlierRunIds(3),
    /3 keycloak identities point at an account whose id is not the old user id/,
  );
});

test('strips apikey.reference_id', () => {
  assert.ok(STRIP_COLUMNS.some(([t, c]) => t === 'apikey' && c === 'reference_id'));
});
