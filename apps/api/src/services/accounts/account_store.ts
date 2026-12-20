/**
 * The only module that queries `contact`, `users` and `user_identities`.
 * Phone and email are stored encrypted and found by keyed hash; a value is
 * never written without its hash.
 */

import { and, eq, inArray, notExists, sql } from 'drizzle-orm';
import { decryptPiiBlob, emailLookupHash, encryptPiiBlob, getPiiKey, phoneLookupHash } from '@dpg/auth';
import z, { normalizeE164Phone } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, user_identities, users } from '@api/db/postgres/schema';
import type { DbOrTx } from '@/services/db_types';

export type AccountRow = typeof users.$inferSelect;

export interface ContactDetails {
  name: string | null;
  email: string | null;
  phone: string | null;
  emailVerified: boolean;
  phoneVerified: boolean;
}

/** Account columns a caller may set; ids, contact link, name and audit columns are managed here. */
export type AccountPatch = Partial<
  Omit<
    typeof users.$inferInsert,
    'id' | 'accountType' | 'contactId' | 'nameEnc' | 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy' | 'version'
  >
>;

export interface NewAccount {
  id: string;
  accountType: 'participant' | 'service';
  subject: string;
  name: string | null;
  email: string | null;
  emailVerified: boolean;
  phone: string | null;
  phoneVerified: boolean;
  actor: string;
  account?: AccountPatch;
}

type ConflictResult = { ok: false; code: 'IDENTITY_CONFLICT'; message: string };

const IDP_PROVIDER = 'keycloak';
const PG_UNIQUE_VIOLATION = '23505';
const CONFLICT_CONSTRAINTS = new Set([
  'contact_phone_hash_unique',
  'contact_email_hash_unique',
  'user_identities_pkey',
  'users_pkey',
]);

const pgErrorSchema = z.object({ code: z.string().optional(), constraint: z.string().optional() });

// Drizzle wraps the driver error, so the Postgres fields sit on `cause`.
function isIdentityConflict(err: unknown): boolean {
  const candidates = [err, err instanceof Error ? err.cause : undefined];
  return candidates.some((c) => {
    const parsed = pgErrorSchema.safeParse(c);
    return (
      parsed.success &&
      parsed.data.code === PG_UNIQUE_VIOLATION &&
      parsed.data.constraint !== undefined &&
      CONFLICT_CONSTRAINTS.has(parsed.data.constraint)
    );
  });
}

const enc = (value: string): string => encryptPiiBlob(value, getPiiKey());
const dec = (blob: string): string => decryptPiiBlob(blob, getPiiKey());

async function findParticipantByContactHash(
  column: 'phone' | 'email',
  hash: string,
  exec: DbOrTx,
): Promise<AccountRow | null> {
  const hashCol = column === 'phone' ? contact.phoneHash : contact.emailHash;
  const [row] = await exec
    .select({ account: users })
    .from(contact)
    .innerJoin(users, eq(users.contactId, contact.id))
    .where(and(eq(hashCol, hash), eq(users.accountType, 'participant')))
    .limit(1);
  return row?.account ?? null;
}

export async function findAccountBySubject(subject: string, exec: DbOrTx = db): Promise<AccountRow | null> {
  const [row] = await exec
    .select({ account: users })
    .from(user_identities)
    .innerJoin(users, eq(users.id, user_identities.userId))
    .where(and(eq(user_identities.provider, IDP_PROVIDER), eq(user_identities.subject, subject)))
    .limit(1);
  return row?.account ?? null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Any account type, by primary key: the ids `member` and `apikey` hold. An id
 * that is not a UUID names no account, and is "not found" rather than a query
 * error on the uuid column.
 */
export async function findAccountById(accountId: string, exec: DbOrTx = db): Promise<AccountRow | null> {
  if (!UUID_RE.test(accountId)) return null;
  const [row] = await exec.select().from(users).where(eq(users.id, accountId)).limit(1);
  return row ?? null;
}

export async function findAccountByPhone(raw: string, exec: DbOrTx = db): Promise<AccountRow | null> {
  const e164 = normalizeE164Phone(raw);
  if (e164 === null) return null;
  return findParticipantByContactHash('phone', phoneLookupHash(e164), exec);
}

export async function findAccountByEmail(raw: string, exec: DbOrTx = db): Promise<AccountRow | null> {
  if (raw.trim() === '') return null;
  return findParticipantByContactHash('email', emailLookupHash(raw), exec);
}

type ContactRow = { nameEnc: string | null; c: typeof contact.$inferSelect | null };

const toContactDetails = (row: ContactRow): ContactDetails => ({
  name: row.nameEnc === null ? null : dec(row.nameEnc),
  email: row.c?.emailEnc ? dec(row.c.emailEnc) : null,
  phone: row.c?.phoneEnc ? dec(row.c.phoneEnc) : null,
  emailVerified: row.c?.emailVerifiedAt != null,
  phoneVerified: row.c?.phoneVerifiedAt != null,
});

export async function readContact(accountId: string, exec: DbOrTx = db): Promise<ContactDetails | null> {
  const [row] = await exec
    .select({ nameEnc: users.nameEnc, c: contact })
    .from(users)
    .leftJoin(contact, eq(contact.id, users.contactId))
    .where(eq(users.id, accountId))
    .limit(1);
  return row ? toContactDetails(row) : null;
}

/** Accounts by primary key in one query; ids that are not UUIDs or name no account are left out. */
export async function findAccountsByIds(accountIds: string[], exec: DbOrTx = db): Promise<AccountRow[]> {
  const ids = [...new Set(accountIds.filter((id) => UUID_RE.test(id)))];
  if (ids.length === 0) return [];
  return exec.select().from(users).where(inArray(users.id, ids));
}

/** {@link readContact} for many accounts in one query, keyed by account id. */
export async function readContacts(accountIds: string[], exec: DbOrTx = db): Promise<Map<string, ContactDetails>> {
  const ids = [...new Set(accountIds.filter((id) => UUID_RE.test(id)))];
  if (ids.length === 0) return new Map();
  const rows = await exec
    .select({ id: users.id, nameEnc: users.nameEnc, c: contact })
    .from(users)
    .leftJoin(contact, eq(contact.id, users.contactId))
    .where(inArray(users.id, ids));
  return new Map(rows.map((row) => [row.id, toContactDetails(row)]));
}

/**
 * Deletes an account; its identities go with it (cascade). Its contact is
 * deleted too unless another account still uses it.
 */
export async function deleteAccount(accountId: string, exec: DbOrTx = db): Promise<void> {
  if (!UUID_RE.test(accountId)) return;
  await exec.transaction(async (tx) => {
    const [gone] = await tx.delete(users).where(eq(users.id, accountId)).returning({ contactId: users.contactId });
    const contactId = gone?.contactId;
    if (!contactId) return;
    await tx
      .delete(contact)
      .where(
        and(
          eq(contact.id, contactId),
          notExists(tx.select({ id: users.id }).from(users).where(eq(users.contactId, contactId))),
        ),
      );
  });
}

async function insertContact(
  tx: DbOrTx,
  phone: string | null,
  email: string | null,
  input: NewAccount,
): Promise<string> {
  const verifiedAt = (flag: boolean) => (flag ? new Date() : null);
  const [c] = await tx
    .insert(contact)
    .values({
      phoneEnc: phone === null ? null : enc(phone),
      phoneHash: phone === null ? null : phoneLookupHash(phone),
      emailEnc: email === null ? null : enc(email),
      emailHash: email === null ? null : emailLookupHash(email),
      phoneVerifiedAt: phone === null ? null : verifiedAt(input.phoneVerified),
      emailVerifiedAt: email === null ? null : verifiedAt(input.emailVerified),
      createdBy: input.actor,
      updatedBy: input.actor,
    })
    .returning({ id: contact.id });
  if (!c) throw new Error('contact insert returned no row');
  return c.id;
}

export async function createAccount(
  input: NewAccount,
  exec: DbOrTx = db,
): Promise<{ ok: true; id: string } | { ok: false; code: 'IDENTITY_CONFLICT' | 'CONTACT_REQUIRED'; message: string }> {
  const phone = input.phone === null ? null : normalizeE164Phone(input.phone);
  const email = input.email !== null && input.email.trim() !== '' ? input.email.trim() : null;
  const isService = input.accountType === 'service';

  if (!isService && phone === null && email === null) {
    return { ok: false, code: 'CONTACT_REQUIRED', message: 'A participant needs a phone or an email.' };
  }

  try {
    // Nested inside a caller's transaction this becomes a savepoint.
    await exec.transaction(async (tx) => {
      const contactId = isService ? null : await insertContact(tx, phone, email, input);
      await tx.insert(users).values({
        ...input.account,
        id: input.id,
        accountType: input.accountType,
        contactId,
        nameEnc: input.name === null ? null : enc(input.name),
        createdBy: input.actor,
        updatedBy: input.actor,
      });
      await tx.insert(user_identities).values({
        provider: IDP_PROVIDER,
        subject: input.subject,
        userId: input.id,
        createdBy: input.actor,
      });
    });
  } catch (err) {
    if (isIdentityConflict(err)) {
      return { ok: false, code: 'IDENTITY_CONFLICT', message: 'That phone, email or sign-in already belongs to an account.' };
    }
    throw err;
  }
  return { ok: true, id: input.id };
}

type ContactPatch = Partial<Pick<ContactDetails, 'name' | 'email' | 'phone' | 'emailVerified' | 'phoneVerified'>>;
type StoredContact = typeof contact.$inferSelect;
type ContactSet = Partial<typeof contact.$inferInsert>;

/** The lookup hash after the pending changes, or null when the value is absent. */
function finalHash(set: ContactSet, current: StoredContact, kind: 'email' | 'phone'): string | null {
  if (kind === 'email') return 'emailHash' in set ? (set.emailHash ?? null) : current.emailHash;
  return 'phoneHash' in set ? (set.phoneHash ?? null) : current.phoneHash;
}

function applyEmail(set: ContactSet, current: StoredContact, email: string | null): void {
  const next = email === null || email.trim() === '' ? null : email.trim();
  const nextHash = next === null ? null : emailLookupHash(next);
  if (nextHash === current.emailHash) return;
  set.emailEnc = next === null ? null : enc(next);
  set.emailHash = nextHash;
  set.emailVerifiedAt = null;
}

function applyPhone(set: ContactSet, current: StoredContact, phone: string | null): void {
  if (phone === null) {
    set.phoneEnc = null;
    set.phoneHash = null;
    set.phoneVerifiedAt = null;
    return;
  }
  // A phone that does not normalise leaves the stored phone unchanged.
  const normalised = normalizeE164Phone(phone);
  if (normalised === null) return;
  const nextHash = phoneLookupHash(normalised);
  if (nextHash === current.phoneHash) return;
  set.phoneEnc = enc(normalised);
  set.phoneHash = nextHash;
  set.phoneVerifiedAt = null;
}

/** A verified flag applies only to a value that is present after the change. */
function applyVerified(
  set: ContactSet,
  current: StoredContact,
  kind: 'email' | 'phone',
  verified: boolean | undefined,
): void {
  if (verified === undefined || finalHash(set, current, kind) === null) return;
  const key = kind === 'email' ? 'emailVerifiedAt' : 'phoneVerifiedAt';
  const when = set[key] === undefined ? current[key] : set[key];
  set[key] = verified ? (when ?? new Date()) : null;
}

/** The contact columns a patch changes; empty when nothing differs. */
function contactChanges(current: StoredContact, patch: ContactPatch): ContactSet {
  const set: ContactSet = {};
  if (patch.email !== undefined) applyEmail(set, current, patch.email);
  if (patch.phone !== undefined) applyPhone(set, current, patch.phone);
  applyVerified(set, current, 'email', patch.emailVerified);
  applyVerified(set, current, 'phone', patch.phoneVerified);
  return set;
}

export async function updateContact(
  accountId: string,
  patch: ContactPatch,
  actor: string,
  exec: DbOrTx = db,
): Promise<{ ok: true } | ConflictResult | { ok: false; code: 'CONTACT_REQUIRED'; message: string }> {
  let refused = false;
  try {
    await exec.transaction(async (tx) => {
      const [row] = await tx
        .select({ contactId: users.contactId, c: contact })
        .from(users)
        .leftJoin(contact, eq(contact.id, users.contactId))
        .where(eq(users.id, accountId))
        .limit(1);
      if (!row) return;

      const writeName = async () => {
        if (patch.name === undefined) return;
        await tx
          .update(users)
          .set({
            nameEnc: patch.name === null ? null : enc(patch.name),
            updatedAt: sql`now()`,
            updatedBy: actor,
            version: sql`${users.version} + 1`,
          })
          .where(eq(users.id, accountId));
      };

      // A service account has no contact row, so contact fields do not apply.
      if (!row.c) {
        await writeName();
        return;
      }
      const current = row.c;
      const set = contactChanges(current, patch);
      if (finalHash(set, current, 'phone') === null && finalHash(set, current, 'email') === null) {
        refused = true;
        return;
      }
      await writeName();
      if (Object.keys(set).length === 0) return;
      await tx
        .update(contact)
        .set({ ...set, updatedAt: sql`now()`, updatedBy: actor, version: sql`${contact.version} + 1` })
        .where(eq(contact.id, current.id));
    });
  } catch (err) {
    if (isIdentityConflict(err)) {
      return { ok: false, code: 'IDENTITY_CONFLICT', message: 'That phone or email already belongs to another account.' };
    }
    throw err;
  }
  if (refused) {
    return { ok: false, code: 'CONTACT_REQUIRED', message: 'An account needs a phone or an email.' };
  }
  return { ok: true };
}

export async function updateAccount(
  accountId: string,
  patch: AccountPatch | undefined,
  actor: string,
  exec: DbOrTx = db,
): Promise<void> {
  await exec
    .update(users)
    .set({ ...patch, updatedAt: sql`now()`, updatedBy: actor, version: sql`${users.version} + 1` })
    .where(eq(users.id, accountId));
}
