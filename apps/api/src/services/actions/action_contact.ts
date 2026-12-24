import { getInteractionPiiRevealStatuses } from '@dpg/schemas';
import type { item_actions } from '@dpg/database';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import type { pii_reveal_audit } from '@api/db/postgres/schema';
import { getCurrentApiBaseUrl } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import { fetchLocalItems } from '@/utils/item_fetch_runtime';
import { fetchLocalItemSnapshot } from '@/utils/action_event_runtime';

type ActionRow = typeof item_actions.$inferSelect;
type ContactItem = Awaited<ReturnType<typeof fetchLocalItems>>['items'][number];
export type RevealAuditRow = typeof pii_reveal_audit.$inferInsert;

/**
 * What the viewer of one side of an action may see of the other side's
 * profile (shared by `GET /action/{id}/contact-details` and
 * `GET /actions/{id}?reveal=contact`):
 *
 * - `retired`: the counterparty retired; its masked view, never revealed.
 * - `not_revealable`: the status is not one the interaction reveals at.
 * - `masked`: the status reveals, but a profile is not live (`self` first).
 * - `revealed`: the private fields, with the audit row to write (null only
 *   when the revealed item has no owner, which is logged).
 */
export type ActionContactOutcome =
  | { kind: 'cross_instance' }
  | { kind: 'other_missing' }
  | { kind: 'interaction_unresolved' }
  | { kind: 'not_revealable' }
  | { kind: 'retired'; item: ContactItem }
  | { kind: 'masked'; reason: 'self' | 'other'; item: ContactItem }
  | { kind: 'revealed'; item: ContactItem; audit: RevealAuditRow | null };

export async function resolveActionContact(
  action: ActionRow,
  viewerSide: 'source' | 'target',
  viewerUserId: string,
  log: FastifyBaseLogger,
): Promise<ActionContactOutcome> {
  const action_id = action.action_id;
  const callerIsSource = viewerSide === 'source';
  const other = callerIsSource
    ? {
        network: action.target_item_network,
        domain: action.target_item_domain,
        type: action.target_item_type,
        id: action.target_item_id,
        instance_url: action.target_item_instance_url,
        owner: action.target_item_owner,
      }
    : {
        network: action.source_item_network,
        domain: action.source_item_domain,
        type: action.source_item_type,
        id: action.source_item_id,
        instance_url: action.source_item_instance_url,
        owner: action.source_item_owner,
      };

  if (other.instance_url !== getCurrentApiBaseUrl()) return { kind: 'cross_instance' };

  // Masked view of the counterparty first; private state is decrypted only
  // once a reveal is allowed. Retired items are included so the response can
  // say "retired" rather than 404/500.
  const maskedResult = await fetchLocalItems({
    item_id: other.id,
    item_network: other.network,
    item_domain: other.domain,
    item_type: other.type,
    item_instance_url: other.instance_url,
    limit: 1,
    offset: 0,
    includePrivateState: false,
  });
  const [maskedItem] = maskedResult.items;
  if (!maskedItem) return { kind: 'other_missing' };

  // Counterparty retired: PII is wiped and the connection cancelled. Must run
  // before the reveal-status gate, since the action is now cancelled.
  if (maskedItem.lifecycle_status === 'retired') return { kind: 'retired', item: maskedItem };

  let revealStatuses: readonly string[];
  try {
    const networkConfig = await getNetworkConfigById(action.target_item_network);
    revealStatuses = getInteractionPiiRevealStatuses(networkConfig, {
      actionType: action.action_type,
      fromNetwork: action.source_item_network,
      fromDomain: action.source_item_domain,
      fromItemType: action.source_item_type,
      toNetwork: action.target_item_network,
      toDomain: action.target_item_domain,
      toItemType: action.target_item_type,
    });
  } catch (err) {
    log.error({ err, action_id }, 'Failed to resolve interaction for reveal');
    return { kind: 'interaction_unresolved' };
  }

  if (!revealStatuses.includes(action.action_status)) return { kind: 'not_revealable' };

  // Gate: caller's own item must be live. The target is always local (this is the target side);
  // gating the source is only possible when it is also local.
  const callerItem = callerIsSource
    ? {
        item_network: action.source_item_network,
        item_domain: action.source_item_domain,
        item_type: action.source_item_type,
        item_id: action.source_item_id,
        item_instance_url: action.source_item_instance_url,
      }
    : {
        item_network: action.target_item_network,
        item_domain: action.target_item_domain,
        item_type: action.target_item_type,
        item_id: action.target_item_id,
        item_instance_url: action.target_item_instance_url,
      };

  const callerSnapshot = await fetchLocalItemSnapshot(db, callerItem);
  // A null snapshot (caller item not local) is treated as live — the gate can
  // only apply to a locally-resolvable profile.
  const callerLive = callerSnapshot ? callerSnapshot.lifecycle_status === 'live' : true;

  // Whose profile blocks the reveal: `self` (the viewer's own is not live)
  // takes precedence over `other`, since it is the one the viewer can act on.
  if (!callerLive) return { kind: 'masked', reason: 'self', item: maskedItem };
  if (maskedItem.lifecycle_status !== 'live') return { kind: 'masked', reason: 'other', item: maskedItem };

  const revealedResult = await fetchLocalItems({
    item_id: other.id,
    item_network: other.network,
    item_domain: other.domain,
    item_type: other.type,
    item_instance_url: other.instance_url,
    limit: 1,
    offset: 0,
    includePrivateState: true,
  });
  const otherItem = revealedResult.items[0] ?? maskedItem;
  // An empty string is no owner either: the column is uuid.
  const revealedItemOwner = other.owner || otherItem.created_by || null;
  if (revealedItemOwner === null) {
    log.warn(
      { action_id, viewer_user_id: viewerUserId, revealed_item_id: other.id },
      'pii_reveal_audit row skipped: the revealed item has no owner'
    );
    return { kind: 'revealed', item: otherItem, audit: null };
  }
  return {
    kind: 'revealed',
    item: otherItem,
    audit: {
      actionId: action.action_id,
      viewerUserId,
      revealedItemId: other.id,
      revealedItemOwner,
      revealedActionType: action.action_type,
      revealedActionStatusAtView: action.action_status,
    },
  };
}

/** Item timestamps as Dates, as the response schema expects. */
export const normalizeDates = <T extends { created_at: unknown; updated_at: unknown }>(item: T) => ({
  ...item,
  created_at: item.created_at instanceof Date ? item.created_at : new Date(item.created_at as string),
  updated_at: item.updated_at instanceof Date ? item.updated_at : new Date(item.updated_at as string),
});
