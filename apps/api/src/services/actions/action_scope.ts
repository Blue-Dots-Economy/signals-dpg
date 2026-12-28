import { and, eq, exists, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { FastifyBaseLogger } from 'fastify';
import { item_actions, items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import type { Caller } from '@/services/authz/caller';
import { checkOrgReach, ORG_NOT_IN_TREE } from '@/services/authz/org_reach';
import { isMinorProfile, notMinorProfile } from '@/services/minor_profile';
import { subjectProfileIds, subjectScopeCondition } from '@/services/authz/subject_scope';
import { namedContactProfileIds } from '@/services/authz/named_contact';
import { ownerScope, type ActionScope } from './owned_actions';

/** The fields of a profile that decide whether a viewer holds it. */
export interface HeldCheckItem {
  item_id: string;
  created_by: string;
  custodian_org_id: string | null;
  subject_birth_year: number | null;
}

export type ActionReadScope =
  | {
      kind: 'scope';
      scope: ActionScope;
      /** Whether the viewer acts from this profile. */
      holds: (item: HeldCheckItem) => boolean;
    }
  /** An org that reaches no custodian: it holds nothing. */
  | { kind: 'none' }
  /** The org tree cannot answer. */
  | { kind: 'unavailable' };

const REACH_CONCURRENCY = 8;

/**
 * The sides of actions a caller reads from (signals-dpg#1060, X4/X5). An owner
 * reads the actions on their own profiles and on those they are a named
 * contact on. An org reads those on the profiles
 * in its custody, reached through the org tree, and never through a minor's
 * profile: an org reads no minor's profile anywhere. A network_service org on
 * its own service token reaches every custodian, still without minors.
 */
export async function actionReadScope(caller: Caller, log: FastifyBaseLogger): Promise<ActionReadScope> {
  if (caller.kind === 'owner' && caller.subject_identity_id !== undefined) {
    return childScope(caller.account_id, caller.subject_identity_id);
  }
  if (caller.kind === 'owner') {
    let named: string[];
    try {
      named = await namedContactProfileIds(caller.account_id);
    } catch (err) {
      log.error({ err }, 'named-contact lookup failed');
      return { kind: 'unavailable' };
    }
    const namedSet = new Set(named);
    return {
      kind: 'scope',
      scope: ownerScope(caller.account_id, named),
      holds: (item) => item.created_by === caller.account_id || namedSet.has(item.item_id),
    };
  }
  if (caller.org_type === 'network_service' && caller.via === 'service') {
    return {
      kind: 'scope',
      scope: heldScope(null),
      holds: (item) => !isMinorProfile(item),
    };
  }
  const reached = await reachedCustodians(caller.org_id, log);
  if (reached === 'unavailable') return { kind: 'unavailable' };
  if (reached.length === 0) return { kind: 'none' };
  const set = new Set(reached);
  return {
    kind: 'scope',
    scope: heldScope(reached),
    holds: (item) => item.custodian_org_id !== null && set.has(item.custodian_org_id) && !isMinorProfile(item),
  };
}

/**
 * A child session reads from the guardian's profiles linked to its identity
 * row only: never a sibling's or the guardian's other profiles.
 */
async function childScope(accountId: string, identityId: string): Promise<ActionReadScope> {
  const linked = await subjectProfileIds(identityId);
  const owner = ownerScope(accountId);
  return {
    kind: 'scope',
    scope: {
      source: and(owner.source, subjectScopeCondition(identityId, item_actions.source_item_id)) ?? owner.source,
      target: and(owner.target, subjectScopeCondition(identityId, item_actions.target_item_id)) ?? owner.target,
    },
    holds: (item) => item.created_by === accountId && linked.has(item.item_id),
  };
}

/**
 * Every custodian the org reaches, checked once each (at most
 * REACH_CONCURRENCY at a time). A custodian the tree does not list is out of
 * reach, as a deleted org is; only an outage of the tree is `unavailable`.
 */
async function reachedCustodians(orgId: string, log: FastifyBaseLogger): Promise<string[] | 'unavailable'> {
  const rows = await db
    .selectDistinct({ custodian: items.custodian_org_id })
    .from(items)
    .where(isNotNull(items.custodian_org_id));
  const custodians = rows.map((r) => r.custodian).filter((c): c is string => c !== null);
  const reached: string[] = [];
  for (let i = 0; i < custodians.length; i += REACH_CONCURRENCY) {
    const batch = custodians.slice(i, i + REACH_CONCURRENCY);
    const results = await Promise.all( // NOSONAR typescript:S9382 bounded batches of reach checks
      batch.map((c) => checkOrgReach({ callerOrgId: orgId, custodianOrgId: c }, log)),
    );
    for (const [j, reach] of results.entries()) {
      const custodian = batch[j];
      if (reach.kind === 'reach' && custodian !== undefined) reached.push(custodian);
      else if (reach.kind === 'unavailable' && reach.reason !== ORG_NOT_IN_TREE) return 'unavailable';
    }
  }
  return reached;
}

/** Each side held when its profile is in custody of one of `custodians` (null: any profile) and not a minor's. */
function heldScope(custodians: string[] | null): ActionScope {
  const held = (id: AnyPgColumn, network: AnyPgColumn, domain: AnyPgColumn): SQL =>
    exists(
      db
        .select({ one: sql`1` })
        .from(items)
        .where(
          and(
            eq(items.item_network, network),
            eq(items.item_domain, domain),
            eq(items.item_id, id),
            custodians === null ? undefined : inArray(items.custodian_org_id, custodians),
            notMinorProfile(),
          ),
        ),
    );
  return {
    source: held(item_actions.source_item_id, item_actions.source_item_network, item_actions.source_item_domain),
    target: held(item_actions.target_item_id, item_actions.target_item_network, item_actions.target_item_domain),
  };
}
