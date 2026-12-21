/**
 * A minor's profile (#1095): the guardian's account owns it and the minor is
 * its subject, recorded as `items.subject_birth_year`. Null means the owner is
 * the subject.
 */
import { and, count, eq, gte, isNotNull, ne } from 'drizzle-orm';
import { items } from '@dpg/database';
import type { DbOrTx } from '@/services/db_types';
import { isMinor } from '@/services/minor';

/** The earliest birth year that is still a minor this year (same `<= 18` rule as `isMinor`). */
export function minorBirthYearFloor(now: Date = new Date()): number {
  return now.getUTCFullYear() - 18;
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

/** The owner's minor profiles that are not retired: the wards counted against `MAX_WARDS_PER_GUARDIAN`. */
export async function countWardProfiles(exec: DbOrTx, ownerAccountId: string, now: Date = new Date()): Promise<number> {
  const [row] = await exec
    .select({ n: count() })
    .from(items)
    .where(
      and(
        eq(items.created_by, ownerAccountId),
        ne(items.lifecycle_status, 'retired'),
        isNotNull(items.subject_birth_year),
        gte(items.subject_birth_year, minorBirthYearFloor(now)),
      ),
    );
  return row?.n ?? 0;
}
