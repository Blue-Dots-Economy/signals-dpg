import { and, eq, gte, inArray, isNotNull } from 'drizzle-orm';
import { items } from '@dpg/database';
import { profile_contact } from '@api/db/postgres/schema';
import { findChildIdentities, readContactKeys } from '@/services/accounts/account_store';
import type { DbOrTx } from '@/services/db_types';
import { minorBirthYearFloor, tallyWards } from '@/services/minor_profile';

/**
 * The wards counted against `MAX_WARDS_PER_GUARDIAN` (see `tallyWards`).
 * `pendingChild` adds a child row that is about to be created, so a sign-up
 * can check the count it would leave.
 */
export async function countWards(
  exec: DbOrTx,
  guardianId: string,
  options: { pendingChild?: { subjectContactId: string | null }; now?: Date } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const [children, keys, profiles] = await Promise.all([
    findChildIdentities(guardianId, exec),
    readContactKeys(guardianId, exec),
    exec
      .select({
        subjectContactId: profile_contact.contactId,
        subjectIdentityId: profile_contact.subjectIdentityId,
      })
      .from(items)
      .leftJoin(
        profile_contact,
        and(eq(profile_contact.itemId, items.item_id), eq(profile_contact.role, 'subject')),
      )
      .where(
        and(
          eq(items.created_by, guardianId),
          inArray(items.lifecycle_status, ['live', 'draft']),
          isNotNull(items.subject_birth_year),
          gte(items.subject_birth_year, minorBirthYearFloor(now)),
        ),
      ),
  ]);
  const pending = options.pendingChild ? [{ id: 'pending', subjectContactId: options.pendingChild.subjectContactId }] : [];
  return tallyWards({
    guardianContactId: keys?.contactId ?? null,
    children: [...children, ...pending],
    profiles,
  });
}
