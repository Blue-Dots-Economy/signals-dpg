import { and, desc, inArray, or, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { item_actions, items } from '@dpg/database';
import {
  getActionInteraction,
  getDomainItemSchema,
  interactionInputOf,
  splitItemStateByPrivacy,
  type NetworkConfigDocument,
  type VoiceCallerRequest,
  type VoiceRequestStatus,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { servedNetworks } from '@/routes/v1/admin/_participant_items';
import { buildActionView, type ActionViewRow } from '@/services/actions/action_view';
import { cancelStatusesOf, finalStatusesOf, isStatusDefined, mayAnswerWith } from '@/services/actions/status_order';
import { minorItemIds } from '@/services/minor_profile';
import { withoutContactFields } from './profile_details';
import { partyNeeds, requestNeeds, type VoiceStanding } from './profile_rules';
import type { VoiceProfile } from './voice_caller';

type ConfigReader = (network: string) => Promise<NetworkConfigDocument | null>;

/** The requests on these profiles, open ones first, then the latest changed. */
export async function readRequestRows(
  itemIds: string[],
  limit: number,
  configOf: ConfigReader,
): Promise<{ rows: ActionViewRow[]; more: boolean }> {
  if (itemIds.length === 0) return { rows: [], more: false };
  const configs = await Promise.all(servedNetworks().map(configOf));
  const final = new Set(
    configs.flatMap((config) =>
      Object.values(config?.actions ?? {}).flatMap((action) => action.interactions.flatMap(finalStatusesOf)),
    ),
  );
  const rows = await db
    .select()
    .from(item_actions)
    .where(
      and(
        inArray(item_actions.partition_network, servedNetworks()),
        or(inArray(item_actions.source_item_id, itemIds), inArray(item_actions.target_item_id, itemIds)),
      ),
    )
    .orderBy(
      final.size === 0 ? sql`false` : sql`${inArray(item_actions.action_status, [...final])}`,
      desc(item_actions.updated_at),
      desc(item_actions.action_id),
    )
    .limit(limit + 1);
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

/**
 * What the caller can change a request to now: the sender may withdraw it until
 * it is answered, and the receiver answers in the network's own order while
 * both profiles are live.
 */
export function allowedStatuses(input: {
  config: NetworkConfigDocument;
  row: ActionViewRow;
  direction: VoiceCallerRequest['direction'];
  profile: VoiceProfile;
  standing: VoiceStanding;
  other_live: boolean;
}): VoiceRequestStatus[] {
  const { config, row, direction, profile, standing } = input;
  const interaction = getActionInteraction(config, interactionInputOf(row));
  if (direction === 'sent') {
    const open = row.update_count === 0 && !finalStatusesOf(interaction).includes(row.action_status);
    const mayCancel = open && cancelStatusesOf(interaction).includes('cancelled');
    return mayCancel && partyNeeds(config, profile, standing).length === 0 ? ['cancelled'] : [];
  }
  if (!input.other_live || requestNeeds(config, profile, standing).length > 0) return [];
  return (['accepted', 'rejected'] as const).filter(
    (status) => isStatusDefined(interaction, status) && mayAnswerWith(interaction, row.action_status, status),
  );
}

/** What was sent with the request, without anything the sender's profile keeps private. */
function sentDetails(config: NetworkConfigDocument, row: ActionViewRow): Record<string, unknown> {
  const { source_item_domain: domain, source_item_type: itemType, requirements_snapshot: sent } = row;
  const { publicState } = splitItemStateByPrivacy(getDomainItemSchema(config, domain, itemType), sent);
  return withoutContactFields(config, domain, publicState);
}

/** The rows as the caller may hear them. The other party's phone and email are never in them. */
export async function describeRequests(
  rows: ActionViewRow[],
  profiles: ReadonlyMap<string, VoiceProfile>,
  standingOf: (profile: VoiceProfile) => Promise<VoiceStanding>,
  configOf: ConfigReader,
  log: FastifyBaseLogger,
): Promise<VoiceCallerRequest[]> {
  if (rows.length === 0) return [];
  const isReceived = (row: ActionViewRow) => profiles.has(row.target_item_id);
  const otherIds = [...new Set(rows.map((row) => (isReceived(row) ? row.source_item_id : row.target_item_id)))];
  const [minors, others] = await Promise.all([
    minorItemIds(otherIds),
    db
      .select({ item_id: items.item_id, status: items.lifecycle_status })
      .from(items)
      .where(inArray(items.item_id, otherIds)),
  ]);
  const statusOf = new Map(others.map((item) => [item.item_id, item.status]));
  const view = await buildActionView(rows, {
    sidesOf: (row) => ({ source: !isReceived(row), target: isReceived(row) }),
    revealPrivateNames: true,
    alwaysMaskedItemIds: minors,
    facets: [],
    log,
  });
  await view.resolveRevealStatuses(rows);

  const described = await Promise.all(
    rows.map(async (row): Promise<VoiceCallerRequest | null> => {
      const direction = isReceived(row) ? 'received' : 'sent';
      const [mine, other] =
        direction === 'received'
          ? [row.target_item_id, { id: row.source_item_id, network: row.source_item_network, domain: row.source_item_domain }]
          : [row.source_item_id, { id: row.target_item_id, network: row.target_item_network, domain: row.target_item_domain }];
      const profile = profiles.get(mine);
      if (!profile) return null;
      const [config, senderConfig, otherConfig, counterparty, standing] = await Promise.all([
        configOf(row.target_item_network),
        configOf(row.source_item_network),
        configOf(other.network),
        view.counterpartyFor(row),
        standingOf(profile),
      ]);
      let allowed: VoiceRequestStatus[] = [];
      let details: Record<string, unknown> = {};
      try {
        // A profile on another instance is not here to check; the answer itself is not held up by it either.
        const other_live = (statusOf.get(other.id) ?? 'live') === 'live';
        if (config) allowed = allowedStatuses({ config, row, direction, profile, standing, other_live });
        if (senderConfig) details = sentDetails(senderConfig, row);
      } catch (err) {
        log.warn({ err, action_id: row.action_id }, 'the network no longer defines this kind of request');
      }
      return {
        action_id: row.action_id,
        action_type: row.action_type,
        status: row.action_status,
        direction,
        item_id: mine,
        other_party: {
          item_id: other.id,
          domain: other.domain,
          name: view.visibleName(other.id, row.action_id, row.action_status),
          details: otherConfig
            ? withoutContactFields(otherConfig, other.domain, counterparty?.column_fields ?? {})
            : {},
        },
        details,
        allowed_statuses: allowed,
        created_at: row.created_at.toISOString(),
        updated_at: row.updated_at.toISOString(),
      };
    }),
  );
  return described.filter((request) => request !== null);
}
