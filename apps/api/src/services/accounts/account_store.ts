/**
 * The only module that queries `contact`, `users` and `user_identities`, and
 * the one that moves `profile_contact` links when two contacts merge.
 * Phone and email are stored encrypted and found by keyed hash; a value is
 * never written without its hash.
 */

import { and, eq, inArray, notExists, or, sql } from 'drizzle-orm';
import { childLabelHash, decryptPiiBlob, emailLookupHash, encryptPiiBlob, getPiiKey, phoneLookupHash } from '@dpg/auth';
import z, { normalizeE164Phone } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, profile_contact, user_identities, users } from '@api/db/postgres/schema';
import type { DbOrTx, Tx } from '@/services/db_types';
import { isAccountId } from '@/utils/account_id';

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
const PG_FOREIGN_KEY_VIOLATION = '23503';
const CONFLICT_CONSTRAINTS = new Set([
  'contact_phone_hash_unique',
  'contact_email_hash_unique',
  'user_identities_pkey',
  'user_identities_owner_unique',
  'user_identities_child_name_unique',
  'users_pkey',
]);

const pgErrorSchema = z.object({ code: z.string().optional(), constraint: z.string().optional() });

// Drizzle wraps the driver error, so the Postgres fields sit on `cause`.
function hasPgCode(err: unknown, code: string): boolean {
  const candidates = [err, err instanceof Error ? err.cause : undefined];
  return candidates.some((c) => {
    const parsed = pgErrorSchema.safeParse(c);
    return parsed.success && parsed.data.code === code;
  });
}

function hasConstraintViolation(err: unknown, constraint: string): boolean {
  const candidates = [err, err instanceof Error ? err.cause : undefined];
  return candidates.some((c) => {
    const parsed = pgErrorSchema.safeParse(c);
    return parsed.success && parsed.data.code === PG_UNIQUE_VIOLATION && parsed.data.constraint === constraint;
  });
}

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
    .where(
      and(
        eq(user_identities.provider, IDP_PROVIDER),
        eq(user_identities.subject, subject),
        eq(user_identities.role, 'owner'),
      ),
    )
    .limit(1);
  return row?.account ?? null;
}


/** A sign-in identity row: the account holder (`owner`) or one of their children (`child`). */
export interface IdentityRow {
  id: string;
  userId: string;
  role: 'owner' | 'child';
  subjectContactId: string | null;
}

const identityColumns = () => ({
  id: user_identities.id,
  userId: user_identities.userId,
  role: user_identities.role,
  subjectContactId: user_identities.subjectContactId,
});

/** Every identity row of a provider subject, the owner row first, then children oldest first. */
export async function findIdentitiesBySubject(subject: string, exec: DbOrTx = db): Promise<IdentityRow[]> {
  return exec
    .select(identityColumns())
    .from(user_identities)
    .where(and(eq(user_identities.provider, IDP_PROVIDER), eq(user_identities.subject, subject)))
    .orderBy(sql`${user_identities.role} = 'owner' DESC`, user_identities.createdAt, user_identities.id);
}

/** One identity row, only when it belongs to `subject`. */
export async function findIdentityForSubject(
  id: string,
  subject: string,
  exec: DbOrTx = db,
): Promise<IdentityRow | null> {
  if (!isAccountId(id)) return null;
  const [row] = await exec
    .select(identityColumns())
    .from(user_identities)
    .where(
      and(
        eq(user_identities.id, id),
        eq(user_identities.provider, IDP_PROVIDER),
        eq(user_identities.subject, subject),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** The child rows on an account, oldest first. */
export async function findChildIdentities(accountId: string, exec: DbOrTx = db): Promise<IdentityRow[]> {
  if (!isAccountId(accountId)) return [];
  return exec
    .select(identityColumns())
    .from(user_identities)
    .where(and(eq(user_identities.userId, accountId), eq(user_identities.role, 'child')))
    .orderBy(user_identities.createdAt, user_identities.id);
}

/**
 * The child row that signs in with this phone or email as its own contact,
 * or null. Values are expected already normalised.
 */
export async function findChildIdentityByContact(
  value: { phone: string } | { email: string },
  exec: DbOrTx = db,
): Promise<IdentityRow | null> {
  const where =
    'phone' in value ? eq(contact.phoneHash, phoneLookupHash(value.phone)) : eq(contact.emailHash, emailLookupHash(value.email));
  const [row] = await exec
    .select(identityColumns())
    .from(user_identities)
    .innerJoin(contact, eq(contact.id, user_identities.subjectContactId))
    .where(and(where, eq(user_identities.role, 'child')))
    .limit(1);
  return row ?? null;
}

/** The id of the contact holding this phone or email, or null. Nothing is created. */
export async function findContactIdByValue(
  value: { phone: string } | { email: string },
  exec: DbOrTx = db,
): Promise<string | null> {
  const where =
    'phone' in value ? eq(contact.phoneHash, phoneLookupHash(value.phone)) : eq(contact.emailHash, emailLookupHash(value.email));
  const [row] = await exec.select({ id: contact.id }).from(contact).where(where).limit(1);
  return row?.id ?? null;
}

export interface NewChildIdentity {
  /** The token `sub` the child signs in with: their own, or the guardian's on a shared contact. */
  subject: string;
  /** The guardian account the child acts through. */
  userId: string;
  subjectContactId: string;
  /** The child's name as typed at sign-up; shown in the chooser. */
  label: string;
  actor: string;
}

/**
 * Inserts a child row. A second child of the same name on one sign-in is
 * refused by `user_identities_child_name_unique`, reported as
 * `CHILD_NAME_TAKEN`. The insert runs in a savepoint so the caller's
 * transaction stays usable after that refusal.
 */
export async function insertChildIdentity(
  tx: Tx,
  input: NewChildIdentity,
): Promise<{ ok: true; row: IdentityRow } | { ok: false; code: 'CHILD_NAME_TAKEN' }> {
  try {
    const [row] = await tx.transaction((sp) =>
      sp
        .insert(user_identities)
        .values({
          provider: IDP_PROVIDER,
          subject: input.subject,
          userId: input.userId,
          role: 'child',
          subjectContactId: input.subjectContactId,
          labelEnc: enc(input.label.trim()),
          labelHash: childLabelHash(input.label),
          createdBy: input.actor,
        })
        .returning(identityColumns()),
    );
    if (!row) throw new Error('child identity insert returned no row');
    return { ok: true, row };
  } catch (err) {
    if (hasConstraintViolation(err, 'user_identities_child_name_unique')) return { ok: false, code: 'CHILD_NAME_TAKEN' };
    throw err;
  }
}

/** A child row on this account, or null. */
export async function findChildIdentityOfAccount(
  id: string,
  accountId: string,
  exec: DbOrTx = db,
): Promise<IdentityRow | null> {
  if (!isAccountId(id) || !isAccountId(accountId)) return null;
  const [row] = await exec
    .select(identityColumns())
    .from(user_identities)
    .where(and(eq(user_identities.id, id), eq(user_identities.userId, accountId), eq(user_identities.role, 'child')))
    .limit(1);
  return row ?? null;
}

export interface ChildPromotion {
  /** The child row being replaced. */
  identityId: string;
  /** Its sign-in subject; the new account's id and owner row, as for every account. */
  subject: string;
  /** The child's own contact (`subject_contact_id`). */
  contactId: string;
  name: string | null;
  age: number | null;
  domains: string[];
  actor: string;
}

/**
 * Turns a child row into an account of its own (#1110): a participant account
 * on the child's contact, its owner row for the same sign-in, and the child row
 * deleted. Runs in a savepoint. `CONTACT_HAS_ACCOUNT` when the contact or the
 * sign-in already has an account (a contact shared with the guardian).
 */
export async function promoteChildToAccount(
  input: ChildPromotion,
  exec: DbOrTx = db,
): Promise<{ ok: true; row: IdentityRow } | { ok: false; code: 'CONTACT_HAS_ACCOUNT' }> {
  try {
    const row = await exec.transaction(async (tx) => {
      await tx.insert(users).values({
        id: input.subject,
        accountType: 'participant',
        contactId: input.contactId,
        nameEnc: input.name === null ? null : enc(input.name),
        age: input.age,
        domains: input.domains,
        createdBy: input.actor,
        updatedBy: input.actor,
      });
      const [owner] = await tx
        .insert(user_identities)
        .values({ provider: IDP_PROVIDER, subject: input.subject, userId: input.subject, createdBy: input.actor })
        .returning(identityColumns());
      await tx
        .delete(user_identities)
        .where(and(eq(user_identities.id, input.identityId), eq(user_identities.role, 'child')));
      return owner;
    });
    if (!row) throw new Error('promoteChildToAccount: owner row not returned');
    return { ok: true, row };
  } catch (err) {
    if (isIdentityConflict(err) || hasConstraintViolation(err, 'users_contact_type_unique')) {
      return { ok: false, code: 'CONTACT_HAS_ACCOUNT' };
    }
    throw err;
  }
}

/** The decrypted name on a child row; null for an owner row or an unknown id. */
export async function readIdentityLabel(id: string, exec: DbOrTx = db): Promise<string | null> {
  if (!isAccountId(id)) return null;
  const [row] = await exec
    .select({ labelEnc: user_identities.labelEnc })
    .from(user_identities)
    .where(eq(user_identities.id, id))
    .limit(1);
  return row?.labelEnc ? decryptPiiBlob(row.labelEnc, getPiiKey()) : null;
}

/**
 * Any account type, by primary key: the ids `member` and `apikey` hold. An id
 * that is not a UUID names no account, and is "not found" rather than a query
 * error on the uuid column.
 */
export async function findAccountById(accountId: string, exec: DbOrTx = db): Promise<AccountRow | null> {
  if (!isAccountId(accountId)) return null;
  const [row] = await exec.select().from(users).where(eq(users.id, accountId)).limit(1);
  return row ?? null;
}

/**
 * Whether two accounts belong to one person: they sit on the same contact (a
 * participant and a service account of one phone, say). An account without a
 * contact shares none.
 */
export async function ownersShareContact(exec: DbOrTx, accountA: string, accountB: string): Promise<boolean> {
  if (!isAccountId(accountA) || !isAccountId(accountB)) return false;
  const rows = await exec
    .select({ contactId: users.contactId })
    .from(users)
    .where(inArray(users.id, [accountA, accountB]));
  const [first, second] = rows;
  return (
    rows.length === 2 &&
    first !== undefined &&
    second !== undefined &&
    first.contactId !== null &&
    first.contactId === second.contactId
  );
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

/** Whether the account's phone or email has been verified by a sign-in. */
export async function isContactVerified(accountId: string, exec: DbOrTx = db): Promise<boolean> {
  if (!isAccountId(accountId)) return false;
  const [row] = await exec
    .select({ phone: contact.phoneVerifiedAt, email: contact.emailVerifiedAt })
    .from(users)
    .innerJoin(contact, eq(contact.id, users.contactId))
    .where(eq(users.id, accountId))
    .limit(1);
  return row !== undefined && (row.phone !== null || row.email !== null);
}

/** {@link readContact} for many accounts in one query, keyed by account id. */
export async function readContacts(accountIds: string[], exec: DbOrTx = db): Promise<Map<string, ContactDetails>> {
  const ids = [...new Set(accountIds.filter((id) => isAccountId(id)))];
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
  if (!isAccountId(accountId)) return;
  await exec.transaction(async (tx) => {
    const [gone] = await tx.delete(users).where(eq(users.id, accountId)).returning({ contactId: users.contactId });
    const contactId = gone?.contactId;
    if (!contactId) return;
    // A contact a profile still names stays, with its links (#1047).
    await deleteContactIfOrphan(tx, contactId);
  });
}

/** Raised inside a transaction to roll it back as an identity conflict. */
class ContactInUseError extends Error {}

type HolderRow = Pick<StoredContact, 'id' | 'phoneHash' | 'emailHash' | 'phoneVerifiedAt' | 'emailVerifiedAt'>;

/**
 * Locks the contacts holding either hash, in id order so two writers locking
 * the same pair cannot deadlock on each other.
 */
async function lockHolders(tx: Tx, phoneHash: string | null, emailHash: string | null): Promise<HolderRow[]> {
  const conds = [
    ...(phoneHash === null ? [] : [eq(contact.phoneHash, phoneHash)]),
    ...(emailHash === null ? [] : [eq(contact.emailHash, emailHash)]),
  ];
  if (conds.length === 0) return [];
  return tx
    .select({
      id: contact.id,
      phoneHash: contact.phoneHash,
      emailHash: contact.emailHash,
      phoneVerifiedAt: contact.phoneVerifiedAt,
      emailVerifiedAt: contact.emailVerifiedAt,
    })
    .from(contact)
    .where(or(...conds))
    .orderBy(contact.id)
    .for('update');
}

async function hasAccount(tx: Tx, contactId: string, accountType?: NewAccount['accountType']): Promise<boolean> {
  const [row] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.contactId, contactId), accountType === undefined ? undefined : eq(users.accountType, accountType)))
    .limit(1);
  return row !== undefined;
}

/**
 * Folds a contact no account uses into `into`: its profile links and child
 * sign-ins move across (a link `into` already has under the same role is
 * dropped) and it is deleted. Both rows must already be locked.
 */
async function mergeNamedContact(tx: Tx, from: string, into: string): Promise<void> {
  if (await hasAccount(tx, from)) throw new ContactInUseError();
  await tx.execute(sql`
    UPDATE profile_contact p SET contact_id = ${into}
    WHERE p.contact_id = ${from}
      AND NOT EXISTS (
        SELECT 1 FROM profile_contact q
        WHERE q.item_id = p.item_id AND q.item_network = p.item_network AND q.item_domain = p.item_domain
          AND q.item_type = p.item_type AND q.contact_id = ${into} AND q.role = p.role
      )`);
  await tx.delete(profile_contact).where(eq(profile_contact.contactId, from));
  await tx.update(user_identities).set({ subjectContactId: into }).where(eq(user_identities.subjectContactId, from));
  if (!(await deleteContactIfOrphan(tx, from))) throw new ContactInUseError();
}

/** The normalised values a new participant brings, with their lookup hashes. */
interface ClaimValues {
  phone: string | null;
  phoneHash: string | null;
  email: string | null;
  emailHash: string | null;
}

async function insertClaimedContact(tx: Tx, v: ClaimValues, input: NewAccount, now: Date): Promise<string> {
  const [c] = await tx
    .insert(contact)
    .values({
      phoneEnc: v.phone === null ? null : enc(v.phone),
      phoneHash: v.phoneHash,
      emailEnc: v.email === null ? null : enc(v.email),
      emailHash: v.emailHash,
      phoneVerifiedAt: v.phone === null || !input.phoneVerified ? null : now,
      emailVerifiedAt: v.email === null || !input.emailVerified ? null : now,
      createdBy: input.actor,
      updatedBy: input.actor,
    })
    .returning({ id: contact.id });
  if (!c) throw new Error('contact insert returned no row');
  return c.id;
}

/** True when the phone and the email are held by two different contacts. */
function holdersDiffer(byPhone: HolderRow | undefined, byEmail: HolderRow | undefined): boolean {
  return byPhone !== undefined && byEmail !== undefined && byPhone.id !== byEmail.id;
}

/**
 * Only the caller's own verification proves a value. A stored verified_at
 * proves whoever held the contact before (an account since deleted).
 */
function assertClaimProven(
  v: ClaimValues,
  byPhone: HolderRow | undefined,
  byEmail: HolderRow | undefined,
  input: NewAccount,
): void {
  const phoneProven = input.phoneVerified;
  const emailProven = input.emailVerified;
  if (v.phone !== null && !byPhone && !emailProven) throw new ContactInUseError();
  if (holdersDiffer(byPhone, byEmail) && !(phoneProven && emailProven)) throw new ContactInUseError();
}

function claimPhone(set: ContactSet, target: HolderRow, v: ClaimValues, input: NewAccount): void {
  if (v.phone === null || target.phoneHash === v.phoneHash) return;
  if (target.phoneHash !== null && !input.phoneVerified) throw new ContactInUseError();
  set.phoneEnc = enc(v.phone);
  set.phoneHash = v.phoneHash;
  set.phoneVerifiedAt = null;
}

/**
 * The merged contact's email arrives through this update; an unverified email
 * never replaces one already on the reused contact.
 */
function claimEmail(
  set: ContactSet,
  target: HolderRow,
  byEmail: HolderRow | undefined,
  v: ClaimValues,
  input: NewAccount,
): void {
  if (v.email === null || target.emailHash === v.emailHash) return;
  const emailHeldElsewhere = byEmail !== undefined && byEmail.id !== target.id;
  if (target.emailHash !== null && !input.emailVerified && !emailHeldElsewhere) return;
  set.emailEnc = enc(v.email);
  set.emailHash = v.emailHash;
  set.emailVerifiedAt = emailHeldElsewhere ? (byEmail?.emailVerifiedAt ?? null) : null;
}

function claimVerified(set: ContactSet, target: HolderRow, v: ClaimValues, input: NewAccount, now: Date): void {
  if (input.phoneVerified && v.phone !== null) set.phoneVerifiedAt = target.phoneVerifiedAt ?? now;
  if (input.emailVerified && v.email !== null && (set.emailHash ?? target.emailHash) === v.emailHash) {
    set.emailVerifiedAt = target.emailVerifiedAt ?? now;
  }
}

/**
 * The contact for a new participant (#1047). The one contact already holding
 * the phone (or, with no phone, the email) is reused when it has no account
 * of this type: same value, same person, as if it were created now. Anything
 * that would join two people needs proof: a second contact holding the other
 * value is merged in only when both values are verified, a contact found only
 * by email takes the phone only when the email is verified, and a value
 * already on the reused contact is replaced only by a verified one. Otherwise
 * the result is an identity conflict, as it was before.
 */
async function claimContact(
  tx: Tx,
  phone: string | null,
  email: string | null,
  input: NewAccount,
): Promise<string> {
  const now = new Date();
  const v: ClaimValues = {
    phone,
    phoneHash: phone === null ? null : phoneLookupHash(phone),
    email,
    emailHash: email === null ? null : emailLookupHash(email),
  };
  const holders = await lockHolders(tx, v.phoneHash, v.emailHash);
  const byPhone = v.phoneHash === null ? undefined : holders.find((h) => h.phoneHash === v.phoneHash);
  const byEmail = v.emailHash === null ? undefined : holders.find((h) => h.emailHash === v.emailHash);

  const target = byPhone ?? byEmail;
  if (!target) return insertClaimedContact(tx, v, input, now);

  assertClaimProven(v, byPhone, byEmail, input);
  if (await hasAccount(tx, target.id, input.accountType)) throw new ContactInUseError();
  if (byPhone && byEmail && byPhone.id !== byEmail.id) await mergeNamedContact(tx, byEmail.id, byPhone.id);

  const set: ContactSet = {};
  claimPhone(set, target, v, input);
  claimEmail(set, target, byEmail, v, input);
  claimVerified(set, target, v, input, now);
  if (Object.keys(set).length > 0) {
    await tx
      .update(contact)
      .set({ ...set, updatedAt: sql`now()`, updatedBy: input.actor, version: sql`${contact.version} + 1` })
      .where(eq(contact.id, target.id));
  }
  return target.id;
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
      const contactId = isService ? null : await claimContact(tx, phone, email, input);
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
    if (err instanceof ContactInUseError || isIdentityConflict(err)) {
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

function finalVerified(set: ContactSet, current: StoredContact, key: 'phoneVerifiedAt' | 'emailVerifiedAt'): boolean {
  const when = set[key] === undefined ? current[key] : set[key];
  return when !== null && when !== undefined;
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
      // A new phone or email held by a contact no account uses (one a profile
      // names) is merged into this one, but only when the new value is
      // verified; otherwise, and when an account holds it, it conflicts.
      const holders = await lockHolders(tx, set.phoneHash ?? null, set.emailHash ?? null);
      for (const other of holders) {
        if (other.id === current.id) continue;
        const viaPhone = typeof set.phoneHash === 'string' && other.phoneHash === set.phoneHash;
        const viaEmail = typeof set.emailHash === 'string' && other.emailHash === set.emailHash;
        const proven =
          (!viaPhone || finalVerified(set, current, 'phoneVerifiedAt')) &&
          (!viaEmail || finalVerified(set, current, 'emailVerifiedAt'));
        if (!proven) throw new ContactInUseError();
        await mergeNamedContact(tx, other.id, current.id);
      }
      await tx
        .update(contact)
        .set({ ...set, updatedAt: sql`now()`, updatedBy: actor, version: sql`${contact.version} + 1` })
        .where(eq(contact.id, current.id));
    });
  } catch (err) {
    if (err instanceof ContactInUseError || isIdentityConflict(err)) {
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

/**
 * {@link updateAccount} only while the row is still at `expectedVersion`
 * (optimistic concurrency, `If-Match`). False when another write got there
 * first, or the account does not exist.
 */
export async function updateAccountIfVersion(
  accountId: string,
  expectedVersion: number,
  patch: AccountPatch,
  actor: string,
  exec: DbOrTx = db,
): Promise<boolean> {
  const rows = await exec
    .update(users)
    .set({ ...patch, updatedAt: sql`now()`, updatedBy: actor, version: sql`${users.version} + 1` })
    .where(and(eq(users.id, accountId), eq(users.version, expectedVersion)))
    .returning({ id: users.id });
  return rows.length > 0;
}

const contactIdByHash = async (
  tx: Tx,
  column: 'phone' | 'email',
  hash: string,
  lock: boolean,
): Promise<string | null> => {
  const hashCol = column === 'phone' ? contact.phoneHash : contact.emailHash;
  const query = tx.select({ id: contact.id }).from(contact).where(eq(hashCol, hash)).limit(1);
  // KEY SHARE blocks deleteContactIfOrphan's FOR UPDATE until this transaction
  // has linked the contact, so the contact cannot be deleted under the link.
  const [row] = await (lock ? query.for('key share') : query);
  return row?.id ?? null;
};

/** The phone hash when there is a phone, else the email hash, else null. */
function contactLookupKey(
  phone: string | null,
  email: string | null,
): { column: 'phone' | 'email'; hash: string } | null {
  if (phone !== null) return { column: 'phone', hash: phoneLookupHash(phone) };
  if (email !== null) return { column: 'email', hash: emailLookupHash(email) };
  return null;
}

/** The email a new contact takes: with a phone, none when another contact already holds the email. */
async function emailForNewContact(tx: Tx, phone: string | null, email: string | null): Promise<string | null> {
  if (email === null) return null;
  if (phone === null) return email;
  const holder = await contactIdByHash(tx, 'email', emailLookupHash(email), false);
  return holder === null ? email : null;
}

/** Inserts a contact; null when a concurrent insert of the same value won. */
async function insertNamedContact(
  tx: Tx,
  phone: string | null,
  email: string | null,
  actor: string,
): Promise<string | null> {
  const [created] = await tx
    .insert(contact)
    .values({
      phoneEnc: phone === null ? null : enc(phone),
      phoneHash: phone === null ? null : phoneLookupHash(phone),
      emailEnc: email === null ? null : enc(email),
      emailHash: email === null ? null : emailLookupHash(email),
      createdBy: actor,
      updatedBy: actor,
    })
    .onConflictDoNothing()
    .returning({ id: contact.id });
  return created?.id ?? null;
}

/**
 * The contact for a named phone/email (#1047): found by phone hash when there
 * is a phone, else by email hash, else created with both. A new contact takes
 * the email only when no other contact holds it. An existing contact is never
 * changed. Values are expected already normalised; at least one must be set.
 */
export async function findOrCreateContact(
  tx: Tx,
  value: { phone?: string; email?: string },
  actor: string,
): Promise<string> {
  const phone = value.phone === undefined ? null : normalizeE164Phone(value.phone);
  const email = value.email === undefined || value.email.trim() === '' ? null : value.email.trim();
  const key = contactLookupKey(phone, email);
  if (key === null) throw new Error('findOrCreateContact needs a valid phone or email');
  // A second pass covers a concurrent insert of the same phone or email.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const found = await contactIdByHash(tx, key.column, key.hash, true);
    if (found !== null) return found;
    const ownEmail = await emailForNewContact(tx, phone, email);
    const created = await insertNamedContact(tx, phone, ownEmail, actor);
    if (created !== null) return created;
  }
  throw new Error('contact neither found nor created after a concurrent insert');
}

export interface ContactForAccount {
  phone: string | null;
  email: string | null;
  /** True when this contact, or another holding one of the named values, already has an account. */
  hasAccount: boolean;
}

/**
 * A named contact's stored values (#1240), and whether an account already
 * covers it: one on this contact, or one whose contact holds the phone or email
 * the profile named (a person signing in with either already has an account).
 * Null when the contact is gone.
 */
export async function readContactForAccount(
  contactId: string,
  named: { phone?: string; email?: string },
  exec: DbOrTx = db,
): Promise<ContactForAccount | null> {
  const [row] = await exec.select().from(contact).where(eq(contact.id, contactId)).limit(1);
  if (!row) return null;
  const { phoneHash, emailHash } = contactValueHashes(named);
  const holders = [
    eq(users.contactId, contactId),
    ...(phoneHash === null ? [] : [eq(contact.phoneHash, phoneHash)]),
    ...(emailHash === null ? [] : [eq(contact.emailHash, emailHash)]),
  ];
  const [account] = await exec
    .select({ id: users.id })
    .from(users)
    .innerJoin(contact, eq(contact.id, users.contactId))
    .where(or(...holders))
    .limit(1);
  return { ...contactValues(row), hasAccount: account !== undefined };
}

const contactValues = (row: typeof contact.$inferSelect): { phone: string | null; email: string | null } => ({
  phone: row.phoneEnc === null ? null : dec(row.phoneEnc),
  email: row.emailEnc === null ? null : dec(row.emailEnc),
});

/** A contact's own phone and email, the values its account signs in with; null when it is gone. */
export async function readContactValues(
  contactId: string,
  exec: DbOrTx = db,
): Promise<{ phone: string | null; email: string | null } | null> {
  const [row] = await exec.select().from(contact).where(eq(contact.id, contactId)).limit(1);
  return row ? contactValues(row) : null;
}

/**
 * Deletes a contact no account, no child sign-in and no profile link uses;
 * true when deleted.
 * The row is locked first so a link added concurrently either commits before
 * the check (and is seen) or waits for the delete. A 23503 still means "in
 * use": the delete runs in a savepoint so it leaves the caller's transaction
 * usable.
 */
export async function deleteContactIfOrphan(tx: Tx, contactId: string): Promise<boolean> {
  const [locked] = await tx.select({ id: contact.id }).from(contact).where(eq(contact.id, contactId)).for('update');
  if (!locked) return false;
  try {
    const gone = await tx.transaction((sp) =>
      sp
        .delete(contact)
        .where(
          and(
            eq(contact.id, contactId),
            notExists(sp.select({ id: users.id }).from(users).where(eq(users.contactId, contactId))),
            notExists(
              sp
                .select({ id: user_identities.id })
                .from(user_identities)
                .where(eq(user_identities.subjectContactId, contactId)),
            ),
            notExists(
              sp.select({ id: profile_contact.id }).from(profile_contact).where(eq(profile_contact.contactId, contactId)),
            ),
          ),
        )
        .returning({ id: contact.id }),
    );
    return gone.length > 0;
  } catch (err) {
    if (hasPgCode(err, PG_FOREIGN_KEY_VIOLATION)) return false;
    throw err;
  }
}

export interface ContactKeys {
  contactId: string | null;
  phoneHash: string | null;
  emailHash: string | null;
}

/** The account's contact id and lookup hashes; nothing is decrypted. */
export async function readContactKeys(accountId: string, exec: DbOrTx = db): Promise<ContactKeys | null> {
  if (!isAccountId(accountId)) return null;
  const [row] = await exec
    .select({ contactId: users.contactId, phoneHash: contact.phoneHash, emailHash: contact.emailHash })
    .from(users)
    .leftJoin(contact, eq(contact.id, users.contactId))
    .where(eq(users.id, accountId))
    .limit(1);
  return row ?? null;
}

/** Lookup hashes of already-normalised values, for comparing without decrypting. */
export function contactValueHashes(value: { phone?: string; email?: string }): {
  phoneHash: string | null;
  emailHash: string | null;
} {
  return {
    phoneHash: value.phone === undefined ? null : phoneLookupHash(value.phone),
    emailHash: value.email === undefined ? null : emailLookupHash(value.email),
  };
}
