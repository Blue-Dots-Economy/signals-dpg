import { and, desc, eq, gte, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { items } from '@dpg/database';
import { RESERVED_CONTACT_ROLES } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { profile_contact, user_identities } from '@api/db/postgres/schema';
import { findAccountByPhone, findContactIdByValue } from '@/services/accounts/account_store';
import { isMinor } from '@/services/minor';
import { minorBirthYearFloor, minorItemIds } from '@/services/minor_profile';
import { servedNetworks } from '@/routes/v1/admin/_participant_items';
import { isAccountId } from '@/utils/account_id';

/** Who a voice request is for, from the number on the call. */
export interface VoiceCaller {
  phone: string;
  /** Null when no one has the number yet. */
  contact_id: string | null;
  /** Null until the person has an account. */
  account_id: string | null;
}

/** A profile the caller may use, and whether they own it or are named on it. */
export interface VoiceProfile {
  item_id: string;
  item_network: string;
  item_domain: string;
  item_type: string;
  lifecycle_status: string;
  owner_id: string;
  relation: 'owner' | 'contact';
}

/** The caller, or why they are refused: 18 or under, or an account that is suspended. */
export async function findVoiceCaller(phone: string): Promise<VoiceCaller | 'minor' | 'suspended'> {
  const account = await findAccountByPhone(phone);
  if (account) {
    if (account.banned) return 'suspended';
    if (account.age !== null && isMinor(account.age)) return 'minor';
    return { phone, contact_id: account.contactId, account_id: account.id };
  }
  const contactId = await findContactIdByValue({ phone });
  if (contactId !== null && (await isChildsContact(contactId))) return 'minor';
  return { phone, contact_id: contactId, account_id: null };
}

/** A child has no account of their own: their contact is on their sign-in or on the profile about them. */
async function isChildsContact(contactId: string): Promise<boolean> {
  const [signIn, profile] = await Promise.all([
    db
      .select({ id: user_identities.id })
      .from(user_identities)
      .where(and(eq(user_identities.subjectContactId, contactId), eq(user_identities.role, 'child')))
      .limit(1),
    db
      .select({ id: profile_contact.id })
      .from(profile_contact)
      .innerJoin(
        items,
        and(
          eq(items.item_network, profile_contact.itemNetwork),
          eq(items.item_domain, profile_contact.itemDomain),
          eq(items.item_id, profile_contact.itemId),
        ),
      )
      .where(
        and(
          eq(profile_contact.contactId, contactId),
          eq(profile_contact.role, 'subject'),
          gte(items.subject_birth_year, minorBirthYearFloor()),
        ),
      )
      .limit(1),
  ]);
  return signIn.length > 0 || profile.length > 0;
}

/**
 * The caller's profiles in the networks this instance serves, newest first:
 * the ones they own and the ones that name them. Never a minor's or a retired
 * one.
 */
export async function listVoiceProfiles(
  caller: Pick<VoiceCaller, 'contact_id' | 'account_id'>,
  itemId?: string,
): Promise<VoiceProfile[]> {
  if (caller.contact_id === null) return [];
  const owned = caller.account_id === null ? undefined : eq(items.created_by, caller.account_id);
  const named = and(
    isNull(items.subject_birth_year),
    sql`exists (select 1 from ${profile_contact} where ${and(
      eq(profile_contact.itemId, items.item_id),
      eq(profile_contact.contactId, caller.contact_id),
      notInArray(profile_contact.role, [...RESERVED_CONTACT_ROLES]),
    )})`,
  );
  const rows = await db
    .select({
      item_id: items.item_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      lifecycle_status: items.lifecycle_status,
      owner_id: items.created_by,
    })
    .from(items)
    .where(
      and(
        inArray(items.item_network, servedNetworks()),
        ne(items.lifecycle_status, 'retired'),
        or(owned, named),
        itemId === undefined ? undefined : eq(items.item_id, itemId),
      ),
    )
    .orderBy(desc(items.created_at), desc(items.item_id));
  const minors = await minorItemIds(rows.map((row) => row.item_id));
  return rows
    .filter((row) => !minors.has(row.item_id))
    .map((row) => ({ ...row, relation: row.owner_id === caller.account_id ? 'owner' : 'contact' }));
}

/**
 * The profile, when the caller owns it or is named on it. Null for any other,
 * for a minor's or a retired one, and for an id that names nothing: the bot
 * must not learn which.
 */
export async function findVoiceProfile(
  caller: Pick<VoiceCaller, 'contact_id' | 'account_id'>,
  itemId: string,
): Promise<VoiceProfile | null> {
  if (!isAccountId(itemId)) return null;
  const [profile] = await listVoiceProfiles(caller, itemId);
  return profile ?? null;
}
