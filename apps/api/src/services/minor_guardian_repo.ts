import { and, eq, ne, count, sql } from 'drizzle-orm';
import { normalizeE164Phone } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { minor_guardian } from '@api/db/postgres/schema';
import { encryptGuardianField, decryptGuardianField, guardianRef } from '@/services/guardian_pii';
import { apiConfig } from '@/config';
import { findAccountById, updateAccount } from '@/services/accounts/account_store';
import { isMinor } from '@/services/minor';
import type { DbOrTx } from './item_service';

type GuardianContactType = 'phone' | 'email';

/**
 * How many OTHER wards are already linked to this guardian contact (matched by
 * the deterministic guardian ref). Excludes `excludeUserId` (the ward being
 * (re)linked) so re-submitting the same guardian for the same ward doesn't
 * count against the cap.
 */
export async function countWardsForGuardian(
  ref: string,
  excludeUserId: string | null,
  exec: DbOrTx = db,
): Promise<number> {
  const where = excludeUserId
    ? and(eq(minor_guardian.guardianRef, ref), ne(minor_guardian.userId, excludeUserId))
    : eq(minor_guardian.guardianRef, ref);
  const [row] = await exec.select({ n: count() }).from(minor_guardian).where(where);
  return row?.n ?? 0;
}

/** Thrown by the atomic cap check; call sites map it to a 409 GUARDIAN_WARD_LIMIT. */
export class WardLimitError extends Error {
  constructor() {
    super('GUARDIAN_WARD_LIMIT');
    this.name = 'WardLimitError';
  }
}

/**
 * Enforce `MAX_WARDS_PER_GUARDIAN` atomically INSIDE `tx`, closing the
 * check-then-write race. `isGuardianWardLimitReached` (a bare `SELECT count()`)
 * followed by a separate insert lets two concurrent registrations of the SAME
 * guardian both pass the check and both insert — the `guardian_ref` index is
 * non-unique, so nothing stops the overflow. Here a transaction-scoped advisory
 * lock keyed on the ref serializes those registrations: the recount + insert
 * happen while the lock is held, so the second waiter sees the first's row and
 * is rejected. Must be called before the guardian row is written in the same tx.
 * `excludeUserId` skips the ward being (re)linked so a re-submit isn't counted.
 */
export async function assertWardLimitWithLock(
  tx: DbOrTx,
  ref: string,
  excludeUserId: string | null,
): Promise<void> {
  // hashtext(ref) → int key for the advisory lock; a hash collision only causes
  // harmless extra serialization, never a missed cap.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ref}))`);
  const n = await countWardsForGuardian(ref, excludeUserId, tx);
  if (n >= apiConfig.max_wards_per_guardian) throw new WardLimitError();
}

/**
 * Whether linking another ward to this guardian contact would hit the cap
 * (`MAX_WARDS_PER_GUARDIAN`). `excludeUserId` is the ward being re-linked (so
 * updating an existing ward's guardian doesn't count them twice), or null at
 * signup where no ward id exists yet. Wraps the guardianRef + count + threshold
 * so both the route and the pre-auth signup flow apply the same rule.
 */
export async function isGuardianWardLimitReached(
  contact: string,
  excludeUserId: string | null,
): Promise<boolean> {
  const n = await countWardsForGuardian(guardianRef(contact), excludeUserId);
  return n >= apiConfig.max_wards_per_guardian;
}

/**
 * Warn-and-ack guard: whether a guardian email/phone equals the ward's own
 * contact. Email compared case-insensitively; phones compared in their
 * canonical E.164 form on both sides (R14), so `98765 43210` matches
 * `+919876543210`.
 */
export function guardianContactMatchesWard(args: {
  wardEmail?: string | null;
  wardPhone?: string | null;
  guardianEmail?: string | null;
  guardianPhone?: string | null;
}): boolean {
  const wardEmail = args.wardEmail?.trim().toLowerCase();
  const wardPhone = args.wardPhone ? canonicalGuardianPhone(args.wardPhone) : '';
  const guardianPhone = args.guardianPhone ? canonicalGuardianPhone(args.guardianPhone) : '';
  const emailMatch = !!wardEmail && !!args.guardianEmail && args.guardianEmail.trim().toLowerCase() === wardEmail;
  const phoneMatch = !!wardPhone && !!guardianPhone && guardianPhone === wardPhone;
  return emailMatch || phoneMatch;
}

/** The ward's stored age (years, snapshot at registration), or null. */
export async function getWardAge(userId: string, exec: DbOrTx = db): Promise<number | null> {
  const account = await findAccountById(userId, exec);
  return account?.age ?? null;
}

/** Persist the ward's age on their account; only the ward records their own age, so they are the audit actor. */
export async function setWardAge(userId: string, age: number, exec: DbOrTx = db): Promise<void> {
  await updateAccount(userId, { age }, `account:${userId}`, exec);
}

/**
 * The age-present + under-18 gate shared by the consent handlers. Returns the
 * age on success, or a typed reason (DOB_REQUIRED / NOT_A_MINOR) callers map to
 * 409 — so the pair isn't re-inlined per handler.
 */
export type MinorWardCheck =
  | { ok: true; age: number }
  | { ok: false; code: 'DOB_REQUIRED' | 'NOT_A_MINOR' };
export async function requireMinorWard(userId: string, exec: DbOrTx = db): Promise<MinorWardCheck> {
  const age = await getWardAge(userId, exec);
  if (age === null) return { ok: false, code: 'DOB_REQUIRED' };
  if (!isMinor(age)) return { ok: false, code: 'NOT_A_MINOR' };
  return { ok: true, age };
}

export async function getMinorGuardian(userId: string): Promise<{
  guardianContactType: GuardianContactType | null;
  guardianVerified: boolean;
} | null> {
  const [row] = await db
    .select({
      guardianContactType: minor_guardian.guardianContactType,
      guardianVerified: minor_guardian.guardianVerified,
    })
    .from(minor_guardian)
    .where(eq(minor_guardian.userId, userId))
    .limit(1);
  if (!row) return null;
  return {
    guardianContactType: (row.guardianContactType as GuardianContactType | null) ?? null,
    guardianVerified: row.guardianVerified,
  };
}

/**
 * The canonical form of a guardian phone: E.164 when it can be made so (R14),
 * else the trimmed value. Capture already rejects a non-E.164 phone, so the
 * fallback only keeps a legacy value stable for hashing and comparison; the
 * send path refuses it.
 */
export function canonicalGuardianPhone(value: string): string {
  return normalizeE164Phone(value) ?? value.trim();
}

/**
 * Resolve the single OTP channel from the two guardian contacts — phone is
 * preferred when both are given (per the U18 spec's channel order). Throws if
 * neither is present (callers validate at least one upstream). A phone is
 * returned in its canonical form, so the guardian ref hash and every
 * comparison see one spelling.
 */
export function resolveOtpChannel(input: {
  guardianEmail?: string | null;
  guardianPhone?: string | null;
}): { contact: string; contactType: GuardianContactType } {
  if (input.guardianPhone) {
    return { contact: canonicalGuardianPhone(input.guardianPhone), contactType: 'phone' };
  }
  if (input.guardianEmail) return { contact: input.guardianEmail, contactType: 'email' };
  throw new Error('resolveOtpChannel: at least one guardian contact is required');
}

/**
 * Store guardian details, name + contacts encrypted at rest. Resets verified.
 * Persists BOTH contacts the guardian supplied; `guardian_contact`/`_type`
 * mirror the resolved OTP channel (phone preferred) so the OTP + resend path
 * has a single target to read back.
 */
export async function upsertGuardianDetails(
  userId: string,
  input: { guardianName: string; guardianEmail?: string | null; guardianPhone?: string | null },
): Promise<void> {
  const channel = resolveOtpChannel(input);
  const ref = guardianRef(channel.contact);
  // Upsert: DOB no longer creates a minor_guardian row (it lives on user now),
  // so this may be the first write of the ward's row.
  const fields = {
    guardianName: encryptGuardianField(input.guardianName),
    guardianContact: encryptGuardianField(channel.contact),
    guardianContactType: channel.contactType,
    guardianEmail: input.guardianEmail ? encryptGuardianField(input.guardianEmail) : null,
    guardianPhone: input.guardianPhone
      ? encryptGuardianField(canonicalGuardianPhone(input.guardianPhone))
      : null,
    guardianRef: ref,
    guardianVerified: false,
  };
  // Cap enforced atomically with the write (advisory lock on the ref) so
  // concurrent links to the same guardian can't race past the limit; throws
  // WardLimitError, which the route maps to 409.
  await db.transaction(async (tx) => {
    await assertWardLimitWithLock(tx, ref, userId);
    await tx
      .insert(minor_guardian)
      .values({ userId, ...fields })
      .onConflictDoUpdate({
        target: minor_guardian.userId,
        set: { ...fields, updatedAt: new Date() },
      });
  });
}

/** Decrypt the guardian contact for a transient use (OTP send). */
export async function getGuardianContactPlaintext(
  userId: string,
): Promise<{ contact: string; contactType: GuardianContactType } | null> {
  const [row] = await db
    .select({
      guardianContact: minor_guardian.guardianContact,
      guardianContactType: minor_guardian.guardianContactType,
    })
    .from(minor_guardian)
    .where(eq(minor_guardian.userId, userId))
    .limit(1);
  if (!row?.guardianContact || !row.guardianContactType) return null;
  return {
    contact: decryptGuardianField(row.guardianContact),
    contactType: row.guardianContactType as GuardianContactType,
  };
}

/** Decrypt the guardian's name for a transient use (email/SMS template var). */
export async function getGuardianNamePlaintext(userId: string): Promise<string | null> {
  const [row] = await db
    .select({ guardianName: minor_guardian.guardianName })
    .from(minor_guardian)
    .where(eq(minor_guardian.userId, userId))
    .limit(1);
  return row?.guardianName ? decryptGuardianField(row.guardianName) : null;
}

export async function setGuardianVerified(userId: string): Promise<void> {
  await db
    .update(minor_guardian)
    .set({ guardianVerified: true, updatedAt: new Date() })
    .where(eq(minor_guardian.userId, userId));
}

/**
 * Write an ALREADY-ENCRYPTED guardian name/contact blob directly — no
 * re-encryption. Used by the pre-auth signup-guardian flow (services/
 * signup_guardian.ts): the guardian PII is encrypted before the ward's
 * account exists (keyed on the signup identifier in Redis) and is
 * materialized onto the new user id verbatim once the account is created.
 * Marks `guardian_verified` true — the pre-auth flow only calls this after
 * its own OTP verify has already flipped the pending record's `verified`
 * flag, so re-verification here would be redundant.
 */
export async function writeEncryptedGuardian(
  userId: string,
  input: {
    guardianNameEnc: string;
    guardianContactEnc: string;
    guardianContactType: GuardianContactType;
    guardianEmailEnc?: string | null;
    guardianPhoneEnc?: string | null;
    guardianRef?: string | null;
  },
  exec: DbOrTx = db,
): Promise<void> {
  const fields = {
    guardianName: input.guardianNameEnc,
    guardianContact: input.guardianContactEnc,
    guardianContactType: input.guardianContactType,
    guardianEmail: input.guardianEmailEnc ?? null,
    guardianPhone: input.guardianPhoneEnc ?? null,
    guardianRef: input.guardianRef ?? null,
    guardianVerified: true,
  };
  await exec
    .insert(minor_guardian)
    .values({ userId, ...fields })
    .onConflictDoUpdate({
      target: minor_guardian.userId,
      set: { ...fields, updatedAt: new Date() },
    });
}
