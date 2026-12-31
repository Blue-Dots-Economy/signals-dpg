import { and, eq, exists, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { FastifyBaseLogger } from 'fastify';
import { item_actions, items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import type { Caller } from '@/services/authz/caller';
import { reachedProfiles, type ProfileCustody } from '@/services/authz/profile_reach';
import { isMinorProfile, notMinorProfile } from '@/services/minor_profile';
import { subjectProfileIds, subjectScopeCondition } from '@/services/authz/subject_scope';
import { namedContactProfileIds } from '@/services/authz/named_contact';
import { ownerScope, type ActionScope } from './owned_actions';

/** The fields of a profile that decide whether a viewer holds it. */
export interface HeldCheckItem extends ProfileCustody {
  item_id: string;
  created_by: string;
  subject_birth_year: number | null;
}

export type ActionReadScope =
  | {
      kind: 'scope';
      scope: ActionScope;
      /** Whether the viewer acts from this profile. */
      holds: (item: HeldCheckItem) => boolean;
    }
  /** An org call that reaches no profile. */
  | { kind: 'none' }
  /** The org tree cannot answer. */
  | { kind: 'unavailable' };

/**
 * The sides of actions a caller reads from (signals-dpg#1060, X4/X5). An owner
 * reads the actions on their own profiles and on those they are a named
 * contact on. An org reads those on the profiles
 * it reaches (`reachedProfiles`), and never through a minor's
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
  const reached = await reachedProfiles(caller, custodianOrgs, log);
  if (reached === 'unavailable' || reached === 'none') return { kind: reached };
  return {
    kind: 'scope',
    scope: heldScope(reached.where),
    holds: (item) => reached.holds(item) && !isMinorProfile(item),
  };
}

/**
 * The sides a service reads for one participant: the profiles their account
 * owns, never a minor's profile it holds as guardian. Requests on a deleted
 * profile are not listed: its row, and so its birth year, is gone (the last
 * release still listed them).
 */
export function participantScope(userId: string): ActionScope {
  const owner = ownerScope(userId);
  const adult = heldScope(null);
  return {
    source: and(owner.source, adult.source) ?? owner.source,
    target: and(owner.target, adult.target) ?? owner.target,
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

/** Every org some profile belongs to. */
async function custodianOrgs(): Promise<Array<string | null>> {
  const rows = await db
    .selectDistinct({ custodian: items.custodian_org_id })
    .from(items)
    .where(isNotNull(items.custodian_org_id));
  return rows.map((r) => r.custodian);
}

/** Each side held when its profile matches `reached` (null: any profile) and is not a minor's. */
function heldScope(reached: SQL | null): ActionScope {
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
            reached ?? undefined,
            notMinorProfile(),
          ),
        ),
    );
  return {
    source: held(item_actions.source_item_id, item_actions.source_item_network, item_actions.source_item_domain),
    target: held(item_actions.target_item_id, item_actions.target_item_network, item_actions.target_item_domain),
  };
}
