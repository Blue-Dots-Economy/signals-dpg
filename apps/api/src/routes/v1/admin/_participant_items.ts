import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { items } from '@dpg/database';
import { decryptItemPrivate } from '@/utils/item_decrypt';
import { apiConfig } from '@/config';
import { notMinorProfile } from '@/services/minor_profile';

/** Shared readers for the participant admin routes. */

/**
 * The ordering every participant item list this API returns must use. Exported
 * so `participant_decrypt.ts`, which builds its own select, stays in step.
 *
 * Newest first is contractual: a participant accumulates profiles, and callers
 * read the list head-first (the voice bot keeps only the first 4000 characters
 * of it in a prompt), so the newest profile must not be the one dropped.
 *
 * - `created_at`, not `updated_at`: `updated_at` also moves for writes the
 *   participant never made (lifecycle transitions, consent promotion, the
 *   retire scrub), which would reshuffle the list invisibly.
 * - Rows created in the same millisecond are ordered by the random `item_id`:
 *   stable across calls, but arbitrary.
 */
export const ITEMS_NEWEST_FIRST = [desc(items.created_at), desc(items.item_id)];

/** Distinct networks this instance serves, derived from `SERVED_DOMAINS`. */
/**
 * The custodian an acting org's participant reads are limited to: its own id
 * for an aggregator, none for `network_service`, which reads every profile.
 */
export const custodianScopeFor = (
  acting_org: { org_id: string; org_type: string } | undefined,
): string | undefined => (acting_org?.org_type === 'aggregator' ? acting_org.org_id : undefined);

export const servedNetworks = (): string[] => {
  const set = new Set<string>();
  for (const d of apiConfig.served_domains) set.add(d.network);
  return Array.from(set);
};

/** Whether `org_id` is the custodian of this user's profile `item_id` in a served network. */
export async function isCustodianOfProfile(user_id: string, item_id: string, org_id: string): Promise<boolean> {
  const networks = servedNetworks();
  const [row] = await db
    .select({ item_id: items.item_id })
    .from(items)
    .where(
      and(
        eq(items.item_id, item_id),
        eq(items.created_by, user_id),
        eq(items.custodian_org_id, org_id),
        networks.length > 0 ? inArray(items.item_network, networks) : undefined,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Whether `org_id` is the custodian of at least one of this user's profiles in a served network. */
export async function holdsAnyProfileOf(user_id: string, org_id: string): Promise<boolean> {
  const networks = servedNetworks();
  const [row] = await db
    .select({ item_id: items.item_id })
    .from(items)
    .where(
      and(
        eq(items.created_by, user_id),
        eq(items.custodian_org_id, org_id),
        networks.length > 0 ? inArray(items.item_network, networks) : undefined,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Every item this user owns in a served network, ordered by
 * {@link ITEMS_NEWEST_FIRST}, with private state merged in and the raw
 * encrypted blob dropped. `statuses` narrows to those lifecycle statuses,
 * `limit` keeps only the newest that many and `custodianOrgId` keeps only the
 * profiles that org is the custodian of; omitted, every item comes back.
 */
export async function readItemsForUser(
  user_id: string,
  filter: { statuses?: readonly string[]; limit?: number; custodianOrgId?: string } = {},
) {
  const { statuses, limit, custodianOrgId } = filter;
  const networks = servedNetworks();
  // A minor's profile (#1095) is never returned to an external caller.
  const conditions = [eq(items.created_by, user_id), notMinorProfile()];
  if (networks.length > 0) conditions.push(inArray(items.item_network, networks));
  if (custodianOrgId !== undefined) conditions.push(eq(items.custodian_org_id, custodianOrgId));
  const scope = and(...conditions);
  const query = db
    .select({
      item_id: items.item_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      lifecycle_status: items.lifecycle_status,
      item_state: items.item_state,
      item_locations: items.item_locations,
      item_private_state: items.item_private_state,
      created_at: items.created_at,
      updated_at: items.updated_at,
    })
    .from(items)
    .where(statuses ? and(scope, inArray(items.lifecycle_status, [...statuses])) : scope)
    .orderBy(...ITEMS_NEWEST_FIRST);
  const rows = await (limit === undefined ? query : query.limit(limit));

  return rows.map((r) => {
    const { item_private_state: _drop, ...rest } = r;
    const { mergedState } = decryptItemPrivate({
      item_state: r.item_state as Record<string, unknown>,
      item_private_state: r.item_private_state,
    });
    return {
      ...rest,
      item_state: mergedState,
      created_at: (r.created_at as Date).toISOString(),
      updated_at: (r.updated_at as Date).toISOString(),
    };
  });
}
