import { and, eq, inArray, type SQL } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import { items } from '@dpg/database';
import { isAccountId } from '@/utils/account_id';
import { callerChannel } from './caller_channel';
import { checkOrgReach, ORG_NOT_IN_TREE } from './org_reach';

/**
 * Names the coordinator a service acts for. On an owner's forwarded token it
 * names the owner's own coordinator account (`resolve_session.ts`, #1307); on a
 * coordinator's it is ignored.
 */
export const COORDINATOR_HEADER = 'x-acting-coordinator-id';

/** aggregator-dpg's owner roles: the login reaches its whole org. */
const ORG_WIDE_ROLES: readonly string[] = ['org_admin', 'network_admin'];

/** Which of an org's profiles a call reaches. `missing` reaches none. */
export type CoordinatorScope =
  | { kind: 'org' }
  | { kind: 'coordinator'; coordinator_id: string }
  | { kind: 'missing' };

export interface ProfileCustody {
  custodian_org_id: string | null;
  custodian_coordinator_id: string | null;
}

/** Who looks after a profile: an org and, for an aggregator's, one coordinator in it. */
export interface Custodian {
  org_id: string;
  coordinator_id: string | null;
}

/** The refusal of a create that names no coordinator. */
export const COORDINATOR_REQUIRED = {
  status: 400,
  error: 'COORDINATOR_REQUIRED',
  message: `name the coordinator this is for (${COORDINATOR_HEADER})`,
} as const;

const scopeOf = (id: unknown): CoordinatorScope => {
  const value = typeof id === 'string' ? id.trim() : '';
  return isAccountId(value) ? { kind: 'coordinator', coordinator_id: value } : { kind: 'missing' };
};

/**
 * The coordinator scope of an org call. A forwarded token is limited to the
 * coordinator it names; one that names none is the owner's login, and reaches
 * the whole org only with an owner role. A service must name the coordinator,
 * except with an old org id, which is limited to the coordinator it stood for
 * (until #1270).
 * Anything else is `missing`, never the whole org.
 */
export function coordinatorScope(request: FastifyRequest): CoordinatorScope {
  const forwarded = request.forwarded_user;
  if (forwarded) {
    if (forwarded.user_id !== undefined) return scopeOf(forwarded.user_id);
    return forwarded.roles.some((role) => ORG_WIDE_ROLES.includes(role)) ? { kind: 'org' } : { kind: 'missing' };
  }
  const channel = callerChannel(request);
  if (channel !== 'service' && channel !== 'narrowed') return { kind: 'missing' };
  return scopeOf(request.acting_org?.old_org?.coordinator_id ?? request.headers[COORDINATOR_HEADER]);
}

/**
 * Whether an org call reaches a profile. A coordinator needs both ids to match,
 * so a coordinator who changes org loses the old org's profiles. The org scope
 * covers the org and those below it in the org tree.
 */
export async function checkProfileReach(
  caller: { org_id: string; scope: CoordinatorScope },
  profile: ProfileCustody,
  log: FastifyBaseLogger,
): Promise<'ok' | 'not_found' | 'unavailable'> {
  const { scope } = caller;
  if (scope.kind === 'missing' || profile.custodian_org_id === null) return 'not_found';
  if (scope.kind === 'coordinator') {
    return profile.custodian_org_id === caller.org_id && profile.custodian_coordinator_id === scope.coordinator_id
      ? 'ok'
      : 'not_found';
  }
  const reach = await checkOrgReach({ callerOrgId: caller.org_id, custodianOrgId: profile.custodian_org_id }, log);
  if (reach.kind === 'reach') return 'ok';
  return reach.kind === 'no_reach' ? 'not_found' : 'unavailable';
}

const REACH_CONCURRENCY = 8;

/** The profiles an org call reaches, for a list: as SQL, and as a check on a row already read. */
export interface ReachedProfiles {
  where: SQL;
  holds: (profile: ProfileCustody) => boolean;
}

/**
 * `checkProfileReach` for a list. `candidateOrgs` gives the custodian orgs worth
 * checking; it runs only for the org scope. An org the tree does not list is
 * out of reach, as a deleted org is; only an outage of the tree is `unavailable`.
 */
export async function reachedProfiles(
  caller: { org_id: string; scope: CoordinatorScope },
  candidateOrgs: () => Promise<Array<string | null>>,
  log: FastifyBaseLogger,
): Promise<ReachedProfiles | 'none' | 'unavailable'> {
  const { org_id, scope } = caller;
  if (scope.kind === 'missing') return 'none';
  if (scope.kind === 'coordinator') {
    const own = and(eq(items.custodian_org_id, org_id), eq(items.custodian_coordinator_id, scope.coordinator_id));
    if (own === undefined) return 'none';
    return {
      where: own,
      holds: (p) => p.custodian_org_id === org_id && p.custodian_coordinator_id === scope.coordinator_id,
    };
  }
  const orgs = (await candidateOrgs()).filter((o): o is string => o !== null);
  const reached = new Set<string>();
  for (let i = 0; i < orgs.length; i += REACH_CONCURRENCY) {
    const batch = orgs.slice(i, i + REACH_CONCURRENCY);
    const results = await Promise.all( // NOSONAR typescript:S9382 bounded batches of reach checks
      batch.map(async (org) => ({ org, reach: await checkOrgReach({ callerOrgId: org_id, custodianOrgId: org }, log) })),
    );
    for (const { org, reach } of results) {
      if (reach.kind === 'reach') reached.add(org);
      else if (reach.kind === 'unavailable' && reach.reason !== ORG_NOT_IN_TREE) return 'unavailable';
    }
  }
  if (reached.size === 0) return 'none';
  return {
    where: inArray(items.custodian_org_id, [...reached]),
    holds: (p) => p.custodian_org_id !== null && reached.has(p.custodian_org_id),
  };
}

/** Who a profile created by this call belongs to; null when an aggregator call names no coordinator. */
export function custodianOfNewProfile(caller: {
  org_id: string;
  org_type: 'aggregator' | 'network_service';
  scope: CoordinatorScope;
}): Custodian | null {
  if (caller.scope.kind === 'coordinator') return { org_id: caller.org_id, coordinator_id: caller.scope.coordinator_id };
  return caller.org_type === 'network_service' ? { org_id: caller.org_id, coordinator_id: null } : null;
}

/** The coordinator recorded on a request an org call makes; null for an organisation-wide call or a network service. */
export function performingCoordinator(caller: {
  org_type: 'aggregator' | 'network_service';
  scope: CoordinatorScope;
}): string | null {
  return caller.org_type === 'aggregator' && caller.scope.kind === 'coordinator' ? caller.scope.coordinator_id : null;
}
