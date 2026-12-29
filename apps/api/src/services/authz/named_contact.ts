import { and, eq, inArray, isNull, ne, notInArray, sql, type SQL } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { items } from '@dpg/database';
import { RESERVED_CONTACT_ROLES } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { profile_contact, users } from '@api/db/postgres/schema';
import { isAccountId } from '@/utils/account_id';

/**
 * A person named on a profile (signals-dpg#1208): a signed-in account whose
 * sign-in contact (`users.contact_id`) has a named-contact row on the profile
 * in `profile_contact`, under a role from the domain's `named_contacts` (never
 * the reserved `subject` role). Such an account works with the profile as its
 * owner does, without owning it.
 *
 * Profiles with a `subject_birth_year` and retired profiles are never reached
 * this way. The link itself is removed when the profile edit drops the
 * contact or the profile is retired or deleted, which ends the access.
 */
function namedContactLinks(accountId: string): SQL {
  return sql`select ${profile_contact.itemId} from ${profile_contact}
    inner join ${users} on ${users.contactId} = ${profile_contact.contactId}
    where ${and(
      eq(users.id, accountId),
      eq(users.accountType, 'participant'),
      notInArray(profile_contact.role, [...RESERVED_CONTACT_ROLES]),
    )}`;
}

/** The item conditions every named-contact read adds to the link. */
function reachableProfile(): SQL[] {
  return [isNull(items.subject_birth_year), ne(items.lifecycle_status, 'retired')];
}

/**
 * SQL on `items`: the row is a profile the account is named on. The owner's
 * own rows are matched by the owner condition, not this one.
 */
export function namedContactItemCondition(accountId: string): SQL {
  if (!isAccountId(accountId)) return sql`false`;
  return and(sql`${items.item_id} in (${namedContactLinks(accountId)})`, ...reachableProfile()) ?? sql`false`;
}

/** The named-contact roles the account holds on each of the given profiles. */
export async function namedContactRoles(
  accountId: string,
  itemIds: readonly string[],
): Promise<Map<string, string[]>> {
  const ids = itemIds.filter(isAccountId);
  const roles = new Map<string, string[]>();
  if (!isAccountId(accountId) || ids.length === 0) return roles;
  const rows = await db
    .select({ itemId: profile_contact.itemId, role: profile_contact.role })
    .from(profile_contact)
    .innerJoin(users, eq(users.contactId, profile_contact.contactId))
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
        eq(users.id, accountId),
        eq(users.accountType, 'participant'),
        notInArray(profile_contact.role, [...RESERVED_CONTACT_ROLES]),
        inArray(profile_contact.itemId, ids),
        ne(items.created_by, accountId),
        ...reachableProfile(),
      ),
    );
  for (const row of rows) {
    const held = roles.get(row.itemId) ?? [];
    if (held.includes(row.role)) continue;
    const sorted = [...held, row.role];
    sorted.sort((a, b) => a.localeCompare(b));
    roles.set(row.itemId, sorted);
  }
  return roles;
}

/**
 * Whether the account is named on the profile. A lookup failure is
 * `unavailable` (answered 503), never a grant.
 */
export async function namedContactReach(
  accountId: string,
  itemId: string,
  log: FastifyBaseLogger,
): Promise<'ok' | 'not_found' | 'unavailable'> {
  try {
    const roles = await namedContactRoles(accountId, [itemId]);
    return roles.has(itemId) ? 'ok' : 'not_found';
  } catch (err) {
    log.error({ err, item_id: itemId }, 'named-contact lookup failed');
    return 'unavailable';
  }
}

/** The contacts named on a profile that has named-contact access, each once. */
export async function namedContactIds(itemId: string): Promise<string[]> {
  if (!isAccountId(itemId)) return [];
  const rows = await db
    .selectDistinct({ contactId: profile_contact.contactId })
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
        eq(profile_contact.itemId, itemId),
        notInArray(profile_contact.role, [...RESERVED_CONTACT_ROLES]),
        ...reachableProfile(),
      ),
    )
    .orderBy(profile_contact.contactId);
  return rows.map((r) => r.contactId);
}

/** Every profile the account is named on (not the ones it owns). */
export async function namedContactProfileIds(accountId: string): Promise<string[]> {
  if (!isAccountId(accountId)) return [];
  const rows = await db
    .select({ id: items.item_id })
    .from(items)
    .where(and(namedContactItemCondition(accountId), ne(items.created_by, accountId)));
  return rows.map((r) => r.id);
}
