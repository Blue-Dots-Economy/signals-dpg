/**
 * A minor's profile (#1095): the guardian's account owns it and the minor is
 * its subject, recorded as `items.subject_birth_year`. Null means the owner is
 * the subject.
 */
import { and, count, eq, gte, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import type { DbOrTx } from '@/services/db_types';
import { isMinor } from '@/services/minor';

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

/** The owner's live and draft minor profiles: the wards counted against `MAX_WARDS_PER_GUARDIAN`. */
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

/** The caller's own profile with its subject birth year, or null when the caller does not own it. */
export async function readOwnedProfileSubject(
  ownerUserId: string,
  ref: ProfileRef & { item_type: string },
  exec: DbOrTx = db,
): Promise<{ subject_birth_year: number | null } | null> {
  const [row] = await exec
    .select({ subject_birth_year: items.subject_birth_year })
    .from(items)
    .where(
      and(
        eq(items.item_network, ref.network),
        eq(items.item_domain, ref.item_domain),
        eq(items.item_type, ref.item_type),
        eq(items.item_id, ref.item_id),
        eq(items.created_by, ownerUserId),
      ),
    )
    .limit(1);
  return row ?? null;
}
