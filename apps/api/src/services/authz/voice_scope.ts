import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { profile_contact, users } from '@api/db/postgres/schema';
import { findContactIdByValue } from '@/services/accounts/account_store';
import { isAccountId } from '@/utils/account_id';

/**
 * The caller set of a voice request (#1050): the profiles owned by the
 * accounts on the caller's contact, plus the profiles that name that contact
 * in `profile_contact` (#1047), in any role.
 */

/** The contact holding the caller's number, or null when no one has it yet. */
export async function voiceContactId(phone: string): Promise<string | null> {
  return findContactIdByValue({ phone });
}

/** Rows of `items` (or a join on it) in the caller set of `contactId`. */
export function voiceScopeCondition(
  contactId: string,
  itemId: AnyPgColumn = items.item_id,
  createdBy: AnyPgColumn = items.created_by,
): SQL {
  return sql`(${createdBy} in (select ${users.id} from ${users} where ${eq(users.contactId, contactId)}) or exists (select 1 from ${profile_contact} where ${and(
    eq(profile_contact.itemId, itemId),
    eq(profile_contact.contactId, contactId),
  )}))`;
}

/** Where the profile sits, when the request names it; narrows the partition scan. */
export interface ItemPartition {
  item_network?: string;
  item_domain?: string;
}

/** Whether the profile is in the caller set. A null contact has an empty set. */
export async function isVoiceProfile(
  itemId: string,
  contactId: string | null,
  partition: ItemPartition = {},
): Promise<boolean> {
  if (contactId === null || !isAccountId(itemId)) return false;
  const [row] = await db
    .select({ id: items.item_id })
    .from(items)
    .where(
      and(
        eq(items.item_id, itemId),
        partition.item_network === undefined ? undefined : eq(items.item_network, partition.item_network),
        partition.item_domain === undefined ? undefined : eq(items.item_domain, partition.item_domain),
        voiceScopeCondition(contactId),
      ),
    )
    .limit(1);
  return row !== undefined;
}
