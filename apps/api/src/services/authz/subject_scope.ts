import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { profile_contact } from '@api/db/postgres/schema';
import { isAccountId } from '@/utils/account_id';

/**
 * A child session (`request.subject_scope`) runs as the guardian's account but
 * reaches only the profiles whose `subject` row names its identity row. The
 * join is on `subject_identity_id`, never on the contact: siblings on one
 * shared phone have the same contact and must not see each other's profiles.
 */
export function subjectScopeCondition(identityId: string, itemId: AnyPgColumn = items.item_id): SQL {
  return sql`exists (select 1 from ${profile_contact} where ${and(
    eq(profile_contact.itemId, itemId),
    eq(profile_contact.role, 'subject'),
    eq(profile_contact.subjectIdentityId, identityId),
  )})`;
}

/** Whether the profile's `subject` row names this identity row. */
export async function isSubjectProfile(itemId: string, identityId: string): Promise<boolean> {
  if (!isAccountId(itemId)) return false;
  const [row] = await db
    .select({ id: profile_contact.id })
    .from(profile_contact)
    .where(
      and(
        eq(profile_contact.itemId, itemId),
        eq(profile_contact.role, 'subject'),
        eq(profile_contact.subjectIdentityId, identityId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The ids of the profiles whose `subject` row names this identity row. */
export async function subjectProfileIds(identityId: string): Promise<Set<string>> {
  const rows = await db
    .select({ itemId: profile_contact.itemId })
    .from(profile_contact)
    .where(and(eq(profile_contact.role, 'subject'), eq(profile_contact.subjectIdentityId, identityId)));
  return new Set(rows.map((r) => r.itemId));
}
