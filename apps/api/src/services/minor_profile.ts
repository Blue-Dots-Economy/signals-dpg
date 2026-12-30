/**
 * A minor's profile (#1095): the guardian's account owns it and the minor is
 * its subject, recorded as `items.subject_birth_year`. Null means the owner is
 * the subject.
 */
import { and, count, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { users } from '@api/db/postgres/schema';
import type { DbOrTx } from '@/services/db_types';
import { isMinor } from '@/services/minor';

/**
 * Transaction-scoped advisory lock on the profile owner, so concurrent writes
 * can't both pass a limit count. Per user, not per scope: the age sweep promotes
 * drafts across scopes, and one lock per user leaves no order to deadlock on.
 * Re-entrant within one transaction; under autocommit it releases at once, so
 * callers must be in one.
 */
export async function lockProfileOwner(exec: DbOrTx, ownerId: string): Promise<void> {
  const key = `profile-limit:${ownerId}`;
  await exec.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
}

/** The earliest birth year that is still a minor this year (same `<= 18` rule as `isMinor`). */
export function minorBirthYearFloor(now: Date = new Date()): number {
  return now.getUTCFullYear() - 18;
}

/**
 * SQL condition: the item is not a minor's profile. External callers (aggregator,
 * voice) never read a minor's profile through the guardian's account.
 */
export function notMinorProfile(now: Date = new Date()) {
  return or(isNull(items.subject_birth_year), lt(items.subject_birth_year, minorBirthYearFloor(now)));
}

export function isMinorBirthYear(birthYear: number, now: Date = new Date()): boolean {
  return isMinor(now.getUTCFullYear() - birthYear);
}

/**
 * Whether the profile's subject is a minor now. With a year and no month the
 * subject counts as a minor up to a year after turning 18 (fail-closed).
 */
export function isMinorProfile(item: { subject_birth_year: number | null }, now: Date = new Date()): boolean {
  return typeof item.subject_birth_year === 'number' && isMinorBirthYear(item.subject_birth_year, now);
}

/**
 * Which of these items are about a minor: a minor's profile held by a guardian,
 * or the own profile of an account whose stored age is a minor's. An age that
 * is not on file does not count.
 */
export async function minorItemIds(itemIds: readonly string[], exec: DbOrTx = db): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const rows = await exec
    .select({ item_id: items.item_id, subject_birth_year: items.subject_birth_year, owner_age: users.age })
    .from(items)
    .leftJoin(users, eq(users.id, items.created_by))
    .where(inArray(items.item_id, [...itemIds]));
  const isMinors = (row: (typeof rows)[number]) =>
    row.subject_birth_year === null ? row.owner_age !== null && isMinor(row.owner_age) : isMinorProfile(row);
  return new Set(rows.filter(isMinors).map((row) => row.item_id));
}

/** The owner's live and draft minor profiles. */
export async function countWardProfiles(exec: DbOrTx, ownerAccountId: string, now: Date = new Date()): Promise<number> {
  const [row] = await exec
    .select({ n: count() })
    .from(items)
    .where(
      and(
        eq(items.created_by, ownerAccountId),
        inArray(items.lifecycle_status, ['live', 'draft']),
        isNotNull(items.subject_birth_year),
        gte(items.subject_birth_year, minorBirthYearFloor(now)),
      ),
    );
  return row?.n ?? 0;
}

export interface ProfileRef {
  network: string;
  item_domain: string;
  item_id: string;
}

/**
 * The subject birth year of a profile owned by `created_by` (null when the
 * owner is the subject, or the profile is not theirs). Scoped to the owner so
 * a caller never learns whether someone else's profile is a minor's.
 */
export async function readSubjectBirthYear(
  ref: ProfileRef & { created_by: string },
  exec: DbOrTx = db,
): Promise<number | null> {
  const [row] = await exec
    .select({ subject_birth_year: items.subject_birth_year })
    .from(items)
    .where(
      and(
        eq(items.item_network, ref.network),
        eq(items.item_domain, ref.item_domain),
        eq(items.item_id, ref.item_id),
        eq(items.created_by, ref.created_by),
      ),
    )
    .limit(1);
  return row?.subject_birth_year ?? null;
}

export interface WardTallyInput {
  /** The guardian account's own contact. */
  guardianContactId: string | null;
  /** The account's child rows, plus a row about to be created when projecting a sign-up. */
  children: Array<{ id: string; subjectContactId: string | null }>;
  /** The guardian's live and draft minor profiles, with their `subject` link (null fields when none). */
  profiles: Array<{ subjectContactId: string | null; subjectIdentityId: string | null }>;
}

/**
 * The guardian's wards: each child row; each distinct subject contact of the
 * minor profiles not yet linked to a child row; and each minor profile with
 * no subject row at all. An unlinked profile on an own-phone child's contact
 * is that child's, so it adds nothing. On the guardian's own contact it could
 * be any sibling's, so it still counts once.
 */
export function tallyWards(input: WardTallyInput): number {
  const ownPhoneContacts = new Set(
    input.children
      .map((child) => child.subjectContactId)
      .filter((contactId) => contactId !== null && contactId !== input.guardianContactId),
  );
  const unlinkedContacts = new Set<string>();
  let noSubject = 0;
  for (const profile of input.profiles) {
    if (profile.subjectIdentityId !== null) continue;
    if (profile.subjectContactId === null) noSubject += 1;
    else if (!ownPhoneContacts.has(profile.subjectContactId)) unlinkedContacts.add(profile.subjectContactId);
  }
  return input.children.length + unlinkedContacts.size + noSubject;
}
