import { and, eq } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { items } from '@dpg/database';
import { findAccountById } from '@/services/accounts/account_store';
import type { CustodyCheck } from '@/services/authz/caller';
import { performingCoordinator, type CoordinatorScope, type ProfileCustody } from '@/services/authz/profile_reach';

export type ActingOrg = {
  org_id: string;
  org_type: 'aggregator' | 'network_service';
  service_user_id: string;
};

export type Audit = {
  performed_by_org_id: string | null;
  performed_by_coordinator_id: string | null;
  performed_by_service_user_id: string | null;
};

type ResolveOk = {
  ok: true;
  effective_user_id: string;
  audit: Audit;
};

export type ResolveErr = {
  ok: false;
  status: 400 | 403 | 404 | 503;
  error:
    | 'CANNOT_OVERRIDE_SELF'
    | 'MISSING_ACTING_AS_USER_ID'
    | 'ACTING_ORG_TYPE_NOT_ALLOWED'
    | 'NOT_AUTHORIZED_FOR_TARGET'
    | 'USER_NOT_FOUND'
    | 'PERMISSIONS_UNAVAILABLE';
};

export type ResolveActingActorResult = ResolveOk | ResolveErr;

/** The profile the action is performed from, by its partition key. */
export type SourceItemKey = { item_network: string; item_domain: string; item_id: string };

export type ResolveActingActorInput = {
  acting_org: ActingOrg | undefined;
  request_user_id: string;
  acting_as_user_id: string | undefined;
  source_item: SourceItemKey;
  /**
   * `null` when the user does not exist. Otherwise the custodian of
   * `source_item` when that user owns it, else nulls (no such profile, someone
   * else's, or a profile without a custodian).
   */
  lookup_target: (
    user_id: string,
    source_item: SourceItemKey,
  ) => Promise<ProfileCustody | null>;
  /** Whether the call reaches a profile with this custodian (`checkProfileReach`). */
  check_custody: (profile: ProfileCustody) => Promise<CustodyCheck>;
  /** The coordinator scope of the org call; unused when self-acted. */
  scope: CoordinatorScope;
};

/**
 * Single source of truth for the action on-behalf-of authorization matrix
 * (docs/superpowers/specs/2026-05-23-action-on-behalf-of-network-service-tier-design.md).
 *
 * Two tiers:
 *   - `aggregator`: scoped to the profiles `checkProfileReach` allows. The
 *     check is per profile, so after a custodian move the old coordinator can
 *     no longer act from that profile but still from the person's others.
 *   - `network_service`: unrestricted; any user in the network.
 *
 * Every other org type is rejected. The voice channel holds a
 * `network_service` org and is told apart by the token's `azp`.
 */
export const resolve_acting_actor = async (
  input: ResolveActingActorInput,
): Promise<ResolveActingActorResult> => {
  const { acting_org, request_user_id, acting_as_user_id, source_item, lookup_target, check_custody, scope } = input;

  // 1. Self-acted (no acting_org).
  if (!acting_org) {
    if (acting_as_user_id) {
      return { ok: false, status: 400, error: 'CANNOT_OVERRIDE_SELF' };
    }
    return {
      ok: true,
      effective_user_id: request_user_id,
      audit: { performed_by_org_id: null, performed_by_coordinator_id: null, performed_by_service_user_id: null },
    };
  }

  // 2. Tier gate. `organization.type` is plain nullable text, so a retired or
  //    unknown type can reach here at runtime despite the union; keep this
  //    explicit check.
  if (
    acting_org.org_type !== 'aggregator' &&
    acting_org.org_type !== 'network_service'
  ) {
    return { ok: false, status: 403, error: 'ACTING_ORG_TYPE_NOT_ALLOWED' };
  }

  // 3. acting_as_user_id is required when acting_org is set.
  if (!acting_as_user_id) {
    return { ok: false, status: 400, error: 'MISSING_ACTING_AS_USER_ID' };
  }

  // 4. User existence (both tiers).
  const target = await lookup_target(acting_as_user_id, source_item);
  if (!target) {
    return { ok: false, status: 404, error: 'USER_NOT_FOUND' };
  }

  // 5. Aggregator-only: the source profile must be in its custody.
  //    network_service skips this check (network-wide scope).
  if (acting_org.org_type === 'aggregator') {
    const custody = await check_custody(target);
    if (custody === 'unavailable') return { ok: false, status: 503, error: 'PERMISSIONS_UNAVAILABLE' };
    if (custody === 'not_found') return { ok: false, status: 403, error: 'NOT_AUTHORIZED_FOR_TARGET' };
  }

  return {
    ok: true,
    effective_user_id: acting_as_user_id,
    audit: {
      performed_by_org_id: acting_org.org_id,
      performed_by_coordinator_id: performingCoordinator({ org_type: acting_org.org_type, scope }),
      performed_by_service_user_id: acting_org.service_user_id,
    },
  };
};

/** The default `lookup_target` for resolving the on-behalf-of target. */
export const lookup_target_for_acting = async (
  user_id: string,
  source_item: SourceItemKey,
): Promise<ProfileCustody | null> => {
  // Account first: it rejects a malformed id that the uuid `created_by` would not.
  const account = await findAccountById(user_id);
  if (!account) return null;
  const [profile] = await db
    .select({ custodian_org_id: items.custodian_org_id, custodian_coordinator_id: items.custodian_coordinator_id })
    .from(items)
    .where(
      and(
        eq(items.item_network, source_item.item_network),
        eq(items.item_domain, source_item.item_domain),
        eq(items.item_id, source_item.item_id),
        eq(items.created_by, account.id),
      ),
    )
    .limit(1);
  return profile ?? { custodian_org_id: null, custodian_coordinator_id: null };
};

/** Human-readable messages for each `ResolveErr.error` code. */
export const action_error_messages: Record<ResolveErr['error'], string> = {
  PERMISSIONS_UNAVAILABLE: 'Permissions could not be checked; try again shortly.',
  CANNOT_OVERRIDE_SELF:
    'acting_as_user_id requires an x-acting-org-id header naming an aggregator-type or network_service-type acting org.',
  MISSING_ACTING_AS_USER_ID:
    'aggregator-type or network_service-type acting_org requires acting_as_user_id in the request body.',
  ACTING_ORG_TYPE_NOT_ALLOWED:
    'only aggregator-type or network_service-type acting orgs may act on behalf of users.',
  NOT_AUTHORIZED_FOR_TARGET:
    'source_item is not a profile of acting_as_user_id that this aggregator is the custodian of.',
  USER_NOT_FOUND:
    'acting_as_user_id does not resolve to any user.',
};
