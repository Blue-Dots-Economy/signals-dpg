import { and, eq } from 'drizzle-orm';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { findChildIdentityOfAccount } from '@/services/accounts/account_store';
import { assignSubjectProfile } from '@/services/items/profile_contacts';
import { isMinorProfile } from '@/services/minor_profile';
import { isAccountId } from '@/utils/account_id';

export type AssignProfileToChildResult =
  | { ok: true }
  | {
      ok: false;
      code: 'ITEM_NOT_FOUND' | 'IDENTITY_NOT_FOUND' | 'NOT_A_MINOR_PROFILE' | 'ITEM_RETIRED' | 'PROFILE_ALREADY_ASSIGNED';
    };

/**
 * The guardian says which of their children one of their minor profiles is
 * about (Q1): profiles made before a child signed up on a shared contact
 * cannot be told apart by contact. The profile must be the guardian's own,
 * not retired, with a minor subject; the row must be a child on the guardian's
 * account. Another guardian's profile or row answers as not found.
 */
export async function assignProfileToChild(input: {
  itemId: string;
  identityId: string;
  guardianId: string;
  actor: string;
}): Promise<AssignProfileToChildResult> {
  if (!isAccountId(input.itemId)) return { ok: false, code: 'ITEM_NOT_FOUND' };
  return db.transaction(async (tx) => {
    const [item] = await tx
      .select({
        itemId: items.item_id,
        itemNetwork: items.item_network,
        itemDomain: items.item_domain,
        itemType: items.item_type,
        lifecycleStatus: items.lifecycle_status,
        subjectBirthYear: items.subject_birth_year,
      })
      .from(items)
      .where(and(eq(items.item_id, input.itemId), eq(items.created_by, input.guardianId)))
      .limit(1);
    if (!item) return { ok: false, code: 'ITEM_NOT_FOUND' };
    if (item.lifecycleStatus === 'retired') return { ok: false, code: 'ITEM_RETIRED' };
    if (!isMinorProfile({ subject_birth_year: item.subjectBirthYear })) return { ok: false, code: 'NOT_A_MINOR_PROFILE' };

    const identity = await findChildIdentityOfAccount(input.identityId, input.guardianId, tx);
    if (!identity?.subjectContactId) return { ok: false, code: 'IDENTITY_NOT_FOUND' };

    const { lifecycleStatus: _status, subjectBirthYear: _year, ...ref } = item;
    return assignSubjectProfile(tx, {
      item: ref,
      identity: { id: identity.id, subjectContactId: identity.subjectContactId },
      actor: input.actor,
    });
  });
}
