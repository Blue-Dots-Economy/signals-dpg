/**
 * Decides, without touching the database, what each old `user` row becomes:
 * a contact (participants only), an account and a `keycloak` identity whose
 * subject is the old id (today's Keycloak `sub`). The account keeps the old
 * id, minus a leading `usr_` (service accounts), so every stored owner id
 * still points at it. Rows that cannot be moved
 * are returned in `blocked` with a reason and the old id only, never PII.
 * `taken` holds the lookup hashes already in `contact` (an earlier run).
 */

import { emailLookupHash, encryptPii, phoneLookupHash, uuidv7 } from './crypto.mjs';

// Lowercase canonical form only: users.id is uuid, and Postgres prints it in
// lowercase, so an uppercase id would no longer match the text columns that
// hold it.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_ANY_CASE = new RegExp(UUID.source, 'i');

/** The account id an old user id becomes: the id without a leading `usr_`. */
export const accountId = (oldId) => oldId.replace(/^usr_/, '');

/**
 * An earlier version of this tool gave each account a new uuid v7 id. Users it
 * moved already have an identity, so this version would skip them while every
 * stored owner id points at nothing. Refuse instead; counts only, no ids.
 */
export function assertNoEarlierRunIds(mismatched) {
  if (mismatched > 0) {
    throw new Error(
      `${mismatched} keycloak identities point at an account whose id is not the old user id ` +
        '(an earlier run of this tool gave new ids). Restore the pre-backfill snapshot, or remove those ' +
        'identities, accounts and contacts, then re-run. Nothing written.',
    );
  }
}

const E164 = /^\+[1-9]\d{9,14}$/;
const present = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

export function planBackfill(users, key, taken = new Set()) {
  const rows = [];
  const blocked = [];
  const emailOwner = new Map();
  const idOwner = new Map();

  for (const u of users) {
    const userId = accountId(u.id);
    if (!UUID.test(userId)) {
      blocked.push({ id: u.id, reason: UUID_ANY_CASE.test(userId) ? 'id_uuid_upper_case' : 'id_not_uuid' });
      continue;
    }
    // `x` and `usr_x` would both become account `x`.
    if (idOwner.has(userId)) {
      blocked.push({ id: u.id, reason: `id_same_as_${idOwner.get(userId)}` });
      continue;
    }
    idOwner.set(userId, u.id);

    const nameEnc = present(u.name) ? encryptPii(u.name, key) : null;
    const base = { subject: u.id, userId, nameEnc };

    if (u.is_service) {
      rows.push({ ...base, accountType: 'service', contact: null });
      continue;
    }

    const phone = present(u.phone_number);
    const email = present(u.email);
    if (!phone && !email) {
      blocked.push({ id: u.id, reason: 'no_phone_or_email' });
      continue;
    }
    if (phone && !E164.test(phone)) {
      blocked.push({ id: u.id, reason: 'phone_not_e164' });
      continue;
    }
    const phoneHash = phone ? phoneLookupHash(phone, key) : null;
    const emailHash = email ? emailLookupHash(email, key) : null;
    if (phoneHash && taken.has(phoneHash)) {
      blocked.push({ id: u.id, reason: 'phone_already_has_contact' });
      continue;
    }
    if (emailHash && taken.has(emailHash)) {
      blocked.push({ id: u.id, reason: 'email_already_has_contact' });
      continue;
    }
    // `user.email` is unique as typed; the lookup hash lowercases, so two
    // case variants would collide on contact_email_hash_unique.
    if (emailHash && emailOwner.has(emailHash)) {
      blocked.push({ id: u.id, reason: `email_same_as_${emailOwner.get(emailHash)}` });
      continue;
    }
    if (emailHash) emailOwner.set(emailHash, u.id);

    rows.push({
      ...base,
      accountType: 'participant',
      contact: {
        id: uuidv7(),
        phoneEnc: phone ? encryptPii(phone, key) : null,
        phoneHash,
        emailEnc: email ? encryptPii(email, key) : null,
        emailHash,
      },
    });
  }
  return { rows, blocked };
}
