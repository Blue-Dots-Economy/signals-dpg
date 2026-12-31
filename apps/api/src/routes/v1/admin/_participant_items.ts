import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { item_actions, items } from '@dpg/database';
import z, { PARTICIPANT_ACTIONS_MAX, type ParticipantActionSnapshot } from '@dpg/schemas';
import { decryptItemPrivate } from '@/utils/item_decrypt';
import { apiConfig } from '@/config';
import { notMinorProfile } from '@/services/minor_profile';
import { coordinatorScope, reachedProfiles, type CoordinatorScope } from '@/services/authz/profile_reach';

/** Shared readers for the participant admin routes. */

/**
 * The ordering every participant item list this API returns must use.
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
export const servedNetworks = (): string[] => {
  const set = new Set<string>();
  for (const d of apiConfig.served_domains) set.add(d.network);
  return Array.from(set);
};

/** The org a participant call acts for, with the coordinator it is limited to. */
export type ParticipantCaller = NonNullable<FastifyRequest['acting_org']> & { scope: CoordinatorScope };

export const participantCaller = (request: FastifyRequest): ParticipantCaller | undefined =>
  request.acting_org && { ...request.acting_org, scope: coordinatorScope(request) };

const NO_ROWS = sql`false`;

/**
 * This user's profiles the call reaches, as SQL: undefined (every one) for
 * `network_service`, else what `reachedProfiles` allows.
 */
export async function participantReach(
  caller: ParticipantCaller | undefined,
  user_id: string,
  log: FastifyBaseLogger,
): Promise<{ where: SQL | undefined } | 'unavailable'> {
  if (caller?.org_type !== 'aggregator') return { where: undefined };
  const custodians = async () => {
    const rows = await db
      .selectDistinct({ org: items.custodian_org_id })
      .from(items)
      .where(eq(items.created_by, user_id));
    return rows.map((r) => r.org);
  };
  const reached = await reachedProfiles(caller, custodians, log);
  if (reached === 'unavailable') return reached;
  return { where: reached === 'none' ? NO_ROWS : reached.where };
}

/** Whether one of this user's profiles in a served network (`item_id`, when named) matches `reach`. */
export async function holdsProfileOf(user_id: string, reach: SQL | undefined, item_id?: string): Promise<boolean> {
  const networks = servedNetworks();
  const [row] = await db
    .select({ item_id: items.item_id })
    .from(items)
    .where(
      and(
        eq(items.created_by, user_id),
        reach,
        item_id === undefined ? undefined : eq(items.item_id, item_id),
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
 * `limit` keeps only the newest that many and `reach` (`participantReach`)
 * keeps only the profiles the call reaches; omitted, every item comes back.
 */
export async function readItemsForUser(
  user_id: string,
  filter: { statuses?: readonly string[]; limit?: number; reach?: SQL } = {},
) {
  const { statuses, limit, reach } = filter;
  const networks = servedNetworks();
  // A minor's profile (#1095) is never returned to an external caller.
  const conditions = [eq(items.created_by, user_id), notMinorProfile()];
  if (networks.length > 0) conditions.push(inArray(items.item_network, networks));
  if (reach !== undefined) conditions.push(reach);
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

/**
 * Actions on each of `itemIds`, either side, newest `updated_at` first, at most
 * {@link PARTICIPANT_ACTIONS_MAX} per item. One query for all items.
 *
 * @returns item_id → its actions, and whether that item had more than the cap.
 */
export async function readActionsForItems(
  itemIds: readonly string[],
): Promise<Map<string, { actions: ParticipantActionSnapshot[]; truncated: boolean }>> {
  const byItem = new Map<string, { actions: ParticipantActionSnapshot[]; truncated: boolean }>();
  if (itemIds.length === 0) return byItem;

  const ActionRow = z.object({
    item_id: z.string(),
    direction: z.enum(['sent', 'received']),
    action_id: z.string(),
    action_type: z.string(),
    action_status: z.string(),
    counterparty_network: z.string(),
    counterparty_domain: z.string(),
    counterparty_type: z.string(),
    counterparty_id: z.string(),
    counterparty_instance_url: z.string(),
    remarks: z.string().nullable(),
    created_at: z.coerce.date(),
    updated_at: z.coerce.date(),
  });

  const networks = servedNetworks();
  const side = (ownSide: SQL): SQL =>
    (networks.length > 0 ? and(ownSide, inArray(item_actions.partition_network, networks)) : undefined) ?? ownSide;

  const result = await db.execute(sql`
    SELECT * FROM (
      SELECT x.*, row_number() OVER (
        PARTITION BY x.item_id ORDER BY x.updated_at DESC, x.action_id DESC
      ) AS rn
      FROM (
        SELECT source_item_id AS item_id, 'sent' AS direction,
               action_id, action_type, action_status,
               target_item_network AS counterparty_network,
               target_item_domain AS counterparty_domain,
               target_item_type AS counterparty_type,
               target_item_id AS counterparty_id,
               target_item_instance_url AS counterparty_instance_url,
               remarks, created_at, updated_at
        FROM ${item_actions}
        WHERE ${side(inArray(item_actions.source_item_id, [...itemIds]))}
        UNION ALL
        SELECT target_item_id, 'received',
               action_id, action_type, action_status,
               source_item_network, source_item_domain, source_item_type,
               source_item_id, source_item_instance_url,
               remarks, created_at, updated_at
        FROM ${item_actions}
        WHERE ${side(inArray(item_actions.target_item_id, [...itemIds]))}
      ) x
    ) ranked
    WHERE rn <= ${PARTICIPANT_ACTIONS_MAX + 1}
    ORDER BY item_id, rn
  `);
  const rows = z.array(ActionRow).parse(result.rows);

  for (const r of rows) {
    const entry = byItem.get(r.item_id) ?? { actions: [], truncated: false };
    if (entry.actions.length === PARTICIPANT_ACTIONS_MAX) {
      entry.truncated = true;
    } else {
      entry.actions.push({
        action_id: r.action_id,
        action_type: r.action_type,
        action_status: r.action_status,
        direction: r.direction,
        counterparty_item: {
          item_network: r.counterparty_network,
          item_domain: r.counterparty_domain,
          item_type: r.counterparty_type,
          item_id: r.counterparty_id,
          item_instance_url: r.counterparty_instance_url,
        },
        remarks: r.remarks,
        created_at: r.created_at.toISOString(),
        updated_at: r.updated_at.toISOString(),
      });
    }
    byItem.set(r.item_id, entry);
  }
  return byItem;
}
