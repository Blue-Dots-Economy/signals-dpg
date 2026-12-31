import type { DefaultAggregator } from '@dpg/config';
import { sql } from 'drizzle-orm';
import { apiConfig } from '@/config';
import { findAccountById } from '@/services/accounts/account_store';
import type { DbOrTx } from '@/services/db_types';
import { resolveServedNetworkForDomain } from '@/utils/served_domain_guard';

/**
 * Default-aggregator resolution and tagging. A user arriving through an
 * uncontrolled path (portal self-signup, a cold voice call) is tagged with the
 * aggregator an operator nominated for their (network, domain) binding, so
 * someone owns, verifies and can decrypt them.
 *
 * Design: docs/architecture/api-aggregator-default-aggregator.md
 */

/** Canonical served-domain binding key, same shape as `binding.key` in `served_domain_guard.ts`. */
export const bindingKey = (network: string, domain: string): string => `${network}/${domain}`;

/** The org and coordinator nominated for a binding in `DEFAULT_AGGREGATORS`, or null. */
export const defaultAggregatorFor = (network: string, domain: string): DefaultAggregator | null =>
  apiConfig.default_aggregators.get(bindingKey(network, domain)) ?? null;

/**
 * Fill `users.onboarded_by_org_id` and its coordinator from the default
 * aggregator, only if the org is unset.
 *
 * `IS NULL` makes the tag write-once at the database level, so moving someone
 * between aggregators stays an explicit operation.
 *
 * `onboarded_by_default` marks the user as defaulted rather than genuinely
 * onboarded. It is server-only because `onboarded_via` comes from the request's
 * `channel` and so is caller-controlled.
 *
 * `onboarded_at` uses `coalesce` so an earlier real join date (voice or
 * account-only creates write one with a null org) is kept: `item_metrics.age_days`
 * and `profile_status` derive from it.
 *
 * Stays one conditional statement so the write-once check and the write cannot
 * be separated by a concurrent tag. `actor` is the `updated_by` identity of the
 * caller that triggered the tag.
 *
 * @returns whether this call actually wrote the tag.
 */
export async function tagUserWithDefaultAggregator(
  exec: DbOrTx,
  userId: string,
  network: string,
  domain: string,
  actor: string,
): Promise<{ tagged: boolean }> {
  const fallback = defaultAggregatorFor(network, domain);
  if (fallback === null) return { tagged: false };

  // The second CTE gives the account's custodian-less profiles in this
  // (network, domain) the same org and coordinator, so a profile created before
  // the tag still gets counted under it. Profiles in other domains are never
  // touched: this org is the default of this domain only.
  const updated = await exec.execute<{ id: string }>(sql`
    WITH tagged AS (
    UPDATE users
       SET onboarded_by_org_id = ${fallback.org_id},
           onboarded_by_coordinator_id = ${fallback.coordinator_id}::uuid,
           onboarded_by_default = true,
           onboarded_via = coalesce(onboarded_via, 'self'),
           onboarded_at  = coalesce(onboarded_at, now()),
           version       = version + 1,
           updated_at    = now(),
           updated_by    = ${actor}
     WHERE id = ${userId}
       AND onboarded_by_org_id IS NULL
    RETURNING id, onboarded_by_org_id),
    custodian AS (
      UPDATE items i
         SET custodian_org_id = t.onboarded_by_org_id,
             custodian_coordinator_id = ${fallback.coordinator_id}::uuid,
             updated_at = now(),
             updated_by = ${actor},
             version = i.version + 1
        FROM tagged t
       WHERE i.created_by = t.id
         AND i.item_network = ${network}
         AND i.item_domain = ${domain}
         AND i.custodian_org_id IS NULL)
    SELECT id FROM tagged`);

  return { tagged: updated.rows.length > 0 };
}

export interface OwnerGateContext {
  has_owner: boolean;
  /** Whether a default aggregator is nominated for this binding. */
  default_configured: boolean;
}

/**
 * The two signals the `owner_required` go-live gate needs: whether the profile
 * owner has an owning aggregator, and whether a default is nominated for this
 * binding at all.
 */
export async function resolveOwnerGateContext(
  exec: DbOrTx,
  ownerUserId: string,
  network: string,
  domain: string,
): Promise<OwnerGateContext> {
  const owner = await findAccountById(ownerUserId, exec);

  return {
    // A missing user row counts as "no owner" (fail closed).
    has_owner: Boolean(owner?.onboardedByOrgId),
    default_configured: defaultAggregatorFor(network, domain) !== null,
  };
}

/**
 * Tag a user from the default aggregator for the domain they just joined.
 * Called where `users.domains` is established: `applySignupExtras`
 * (provisioning) and `declareAccountDomain`. `create_item` calls
 * `tagUserWithDefaultAggregator` directly with the request's concrete network.
 *
 * Derives the network from the instance's served bindings because
 * `users.domains` stores a bare domain; an unserved or ambiguous domain leaves
 * the user untagged (see `resolveServedNetworkForDomain`).
 *
 * @returns whether the tag was written.
 */
export async function tagUserForDomain(
  exec: DbOrTx,
  userId: string,
  domain: string,
  actor: string,
): Promise<boolean> {
  const network = resolveServedNetworkForDomain(domain);
  if (!network) return false;

  const { tagged } = await tagUserWithDefaultAggregator(exec, userId, network, domain, actor);
  return tagged;
}
