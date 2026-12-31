import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { assertCustody, type Caller } from '@/services/authz/caller';
import { performingCoordinator } from '@/services/authz/profile_reach';
import { BulkItemFailure } from '@/utils/bulk_runner';
import type { PerformActor } from '@/services/actions/perform_actions';
import type { ActionRow, PartyCheck, PartySide } from '@/services/actions/change_action_status';

type ItemKey = { item_network: string; item_domain: string; item_id: string };

const ITEM_NOT_FOUND = () => new BulkItemFailure('ITEM_NOT_FOUND', 'No profile with this key exists on this instance.');
const ACTION_NOT_FOUND = () => new BulkItemFailure('ACTION_NOT_FOUND', 'Action does not exist on this instance');
const UNAVAILABLE = () =>
  new BulkItemFailure('PERMISSIONS_UNAVAILABLE', 'Permissions could not be checked; try again shortly.');

async function ownership(key: ItemKey) {
  const [row] = await db
    .select({ created_by: items.created_by, custodian_org_id: items.custodian_org_id, custodian_coordinator_id: items.custodian_coordinator_id })
    .from(items)
    .where(
      and(
        eq(items.item_network, key.item_network),
        eq(items.item_domain, key.item_domain),
        eq(items.item_id, key.item_id),
      ),
    )
    .limit(1);
  return row;
}

/**
 * The actor of `POST /actions` (X1): the owner of the source profile. An owner
 * acts from their own profiles, a named contact from the profiles it is named
 * on (signals-dpg#1208), an org for the owner of a profile in its custody. The
 * action stays the owner's; who made it is its `created_by`. A profile outside
 * reach is `ITEM_NOT_FOUND`, never "forbidden".
 */
export function actorFromSource(caller: Caller, acting_org: { service_user_id: string } | undefined, log: FastifyBaseLogger) {
  return async (body: { source_item: ItemKey }): Promise<PerformActor> => {
    const row = await ownership(body.source_item);
    if (!row) return { ok: false, failure: ITEM_NOT_FOUND() };
    const custody = await assertCustody(caller, { ...row, item_id: body.source_item.item_id }, log);
    if (custody === 'unavailable') return { ok: false, failure: UNAVAILABLE() };
    if (custody === 'not_found') return { ok: false, failure: ITEM_NOT_FOUND() };
    return {
      ok: true,
      effective_user_id: row.created_by,
      audit:
        caller.kind === 'org'
          ? {
              performed_by_org_id: caller.org_id,
              performed_by_coordinator_id: performingCoordinator(caller),
              performed_by_service_user_id: acting_org?.service_user_id ?? null,
            }
          : { performed_by_org_id: null, performed_by_coordinator_id: null, performed_by_service_user_id: null },
    };
  };
}

const sideKey = (action: ActionRow, side: PartySide): ItemKey =>
  side === 'source'
    ? { item_network: action.source_item_network, item_domain: action.source_item_domain, item_id: action.source_item_id }
    : { item_network: action.target_item_network, item_domain: action.target_item_domain, item_id: action.target_item_id };

/**
 * Who the caller may act for on one action (X2/X3): an owner for the side
 * whose profile they own or are a named contact on, an org for the side whose profile is in its custody.
 */
export function actionAccess(caller: Caller, log: FastifyBaseLogger) {
  const reach = async (action: ActionRow, side: PartySide): Promise<'ok' | 'not_found' | 'unavailable'> => {
    if (caller.kind === 'owner') {
      // The owner, a named contact on the profile, or (child session) only a
      // profile linked to the child: the one rule in `assertCustody`.
      const owner = side === 'source' ? action.source_item_owner : action.target_item_owner;
      const item = { created_by: owner ?? '', custodian_org_id: null, custodian_coordinator_id: null, item_id: sideKey(action, side).item_id };
      return assertCustody(caller, item, log);
    }
    const row = await ownership(sideKey(action, side));
    if (!row) return 'not_found';
    return assertCustody(caller, { ...row, item_id: sideKey(action, side).item_id }, log);
  };

  const ownerOf = (action: ActionRow, side: PartySide) =>
    side === 'source' ? action.source_item_owner : action.target_item_owner;

  return {
    /** An action with neither side within reach is not disclosed. */
    hiddenFrom: async (action: ActionRow): Promise<BulkItemFailure | null> => {
      const sides = await Promise.all([reach(action, 'source'), reach(action, 'target')]);
      if (sides.includes('ok')) return null;
      return sides.includes('unavailable') ? UNAVAILABLE() : ACTION_NOT_FOUND();
    },
    resolveParty: async (action: ActionRow, side: PartySide): Promise<PartyCheck> => {
      const owner = ownerOf(action, side);
      if ((await reach(action, side)) === 'ok' && owner) return { ok: true, userId: owner };
      return side === 'source'
        ? {
            ok: false,
            failure: new BulkItemFailure('NOT_SOURCE_ITEM_OWNER', 'A request may only be cancelled by its sender.'),
          }
        : {
            ok: false,
            failure: new BulkItemFailure('NOT_TARGET_ITEM_OWNER', 'Only the receiver may answer this request.'),
          };
    },
  };
}
