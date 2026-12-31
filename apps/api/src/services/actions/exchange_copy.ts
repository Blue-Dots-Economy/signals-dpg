import { and, eq, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { ensureActionPartition, item_actions, items } from '@dpg/database';
import { consent_record } from '@api/db/postgres/schema';
import type { NetworkConfig } from '@dpg/config';
import type { ExchangeGate } from '@dpg/schemas';
import { signalsSearchConfig } from '@/config';
import { getNetworkConfigs } from '@/network_configs';
import {
  assertPairCapAvailable,
  maxActionsPerPair,
  terminalStatuses,
  ActionPairCapError,
} from '@/services/action_pair_cap';
import { getWardAge } from '@/services/minor_guardian_repo';
import { isMinor } from '@/services/minor';
import { BulkItemFailure } from '@/utils/bulk_runner';
import { userRef } from '@/utils/user_ref';

/** Status of a copy row until the holding exchange answers. */
export const EXCHANGE_REQUESTED_STATUS = 'requested';
/** Status of a copy row the holding exchange refused; terminal for the pair cap. */
export const EXCHANGE_FAILED_STATUS = 'failed';

interface ItemKey {
  item_network: string;
  item_domain: string;
  item_type: string;
  item_id: string;
}

interface ItemRef extends ItemKey {
  item_instance_url: string;
}

/** A live, unexpired copy of another exchange's record, as this exchange stores it. */
export interface ExchangeCopyTarget {
  /** EXCHANGE_NETWORK_ID: the network whose config governs actions on copies. */
  exchangeNetwork: string;
  /** The holding exchange's id: the copy's `item_network`. */
  peer: string;
  createdBy: string;
  instanceUrl: string;
}

/**
 * The copy the target names, or null. A target is a copy when
 * EXCHANGE_NETWORK_ID is set, its `item_network` is not a configured network,
 * and a live copy that has not expired exists in `items` (R21-10).
 */
export async function findExchangeCopyTarget(ref: ItemKey): Promise<ExchangeCopyTarget | null> {
  const exchangeNetwork = signalsSearchConfig.exchange_network_id;
  if (!exchangeNetwork) return null;
  const configured = (await getNetworkConfigs()).map((config) => config.id);
  if (configured.includes(ref.item_network)) return null;

  const [row] = await db
    .select({
      created_by: items.created_by,
      item_instance_url: items.item_instance_url,
      lifecycle_status: items.lifecycle_status,
    })
    .from(items)
    .where(
      and(
        eq(items.item_network, ref.item_network),
        eq(items.item_domain, ref.item_domain),
        eq(items.item_type, ref.item_type),
        eq(items.item_id, ref.item_id),
        // expires_at is set by signals-search and is not in the Drizzle model.
        sql`"items"."expires_at" > now()`,
      ),
    )
    .limit(1);
  if (!row || row.lifecycle_status !== 'live') return null;
  return {
    exchangeNetwork,
    peer: ref.item_network,
    createdBy: row.created_by,
    instanceUrl: row.item_instance_url,
  };
}


export async function exchangeGateFor(
  userId: string,
  channel: ExchangeGate['channel'],
  guardianVerified: boolean,
): Promise<ExchangeGate> {
  const age = await getWardAge(userId);
  return {
    channel,
    age: age === null ? 'unknown' : isMinor(age) ? 'minor' : 'adult',
    guardian: guardianVerified ? 'verified' : 'not_required',
  };
}

interface ConsentAck {
  acknowledged: true;
  version: number;
  brand?: string | null;
}

/** The statement the acting user ticked at perform on a copy (R24-5). */
export const EXCHANGE_INITIATE_STAGE = 'exchange_initiate';

export interface CopyActionInput {
  actionType: string;
  source: ItemRef;
  /** The copy's key as stored here, with the holding exchange's instance URL. */
  target: ItemRef;
  copy: ExchangeCopyTarget;
  exchangeConfig: NetworkConfig;
  ownerUserId: string;
  requirementsSnapshot: Record<string, unknown>;
  performedByOrgId: string | null;
  performedByServiceUserId: string | null;
  consent: ConsentAck;
  /** The `exchange_initiate` version in force, resolved by the caller from the config. */
  consentVersion: number;
  gate: ExchangeGate;
}

export interface CopyActionResult {
  action_id: string;
  action_type: string;
  action_status: string;
  update_count: number;
  source_item_id: string;
  target_item_id: string;
  exchange: { peer: string; request: Record<string, unknown> };
}

/**
 * Records the acting user's copy row (`requested`) and their exchange_initiate
 * consent in one transaction, and returns the request the Exchange Adapter sends to
 * the holding exchange (C100). Nothing is sent from here.
 */
export async function createCopyAction(input: CopyActionInput): Promise<CopyActionResult> {
  await ensureActionPartition(db, input.copy.peer, input.actionType, { targetForeignKey: false });

  let row: Omit<CopyActionResult, 'exchange'>;
  try {
    row = await db.transaction(async (tx) => {
      await assertPairCapAvailable(tx, {
        network: input.copy.peer,
        sourceItemId: input.source.item_id,
        targetItemId: input.target.item_id,
        cap: maxActionsPerPair(input.exchangeConfig),
        terminal: terminalStatuses(input.exchangeConfig),
      });
      const [created] = await tx
        .insert(item_actions)
        .values({
          action_type: input.actionType,
          partition_network: input.copy.peer,
          action_status: EXCHANGE_REQUESTED_STATUS,
          update_count: 0,
          source_item_network: input.source.item_network,
          source_item_domain: input.source.item_domain,
          source_item_type: input.source.item_type,
          source_item_id: input.source.item_id,
          source_item_instance_url: input.source.item_instance_url,
          source_item_owner: input.ownerUserId,
          target_item_network: input.target.item_network,
          target_item_domain: input.target.item_domain,
          target_item_type: input.target.item_type,
          target_item_id: input.target.item_id,
          target_item_instance_url: input.target.item_instance_url,
          target_item_owner: input.copy.createdBy,
          requirements_snapshot: input.requirementsSnapshot,
          remarks: null,
          performed_by_org_id: input.performedByOrgId,
          performed_by_service_user_id: input.performedByServiceUserId,
        })
        .returning({
          action_id: item_actions.action_id,
          action_type: item_actions.action_type,
          action_status: item_actions.action_status,
          update_count: item_actions.update_count,
          source_item_id: item_actions.source_item_id,
          target_item_id: item_actions.target_item_id,
        });
      if (!created) throw new Error('copy row insert returned nothing');

      await tx.insert(consent_record).values({
        level: 'item',
        consentCategory: 'action',
        actionType: input.actionType,
        actionStage: EXCHANGE_INITIATE_STAGE,
        userId: input.ownerUserId,
        itemId: input.source.item_id,
        actionId: created.action_id,
        network: input.source.item_network,
        brand: input.consent.brand ?? null,
        documentVersion: input.consentVersion,
        source: 'action',
        acceptedAt: new Date(),
        metadata: { exchange: input.copy.peer },
      });
      return created;
    });
  } catch (err) {
    if (err instanceof ActionPairCapError) {
      throw new BulkItemFailure(
        'ACTION_LIMIT_REACHED',
        'An active request already exists between these two profiles.',
      );
    }
    throw err;
  }

  return {
    ...row,
    exchange: {
      peer: input.copy.peer,
      request: {
        action_type: input.actionType,
        source_item: input.source,
        target_item: input.target,
        source_item_owner: userRef(input.ownerUserId),
        requirements_snapshot: input.requirementsSnapshot,
        consent: input.consent,
        exchange_gate: input.gate,
      },
    },
  };
}

/**
 * Whether an action row is a copy row: stored in a partition named by another
 * exchange's id rather than one of this instance's networks.
 */
export async function isExchangeCopyRow(row: { partition_network: string }): Promise<boolean> {
  if (!signalsSearchConfig.exchange_network_id) return false;
  const configured = (await getNetworkConfigs()).map((config) => config.id);
  return !configured.includes(row.partition_network);
}

interface CopyRowKey {
  partition_network: string;
  action_type: string;
  action_id: string;
  action_status: string;
  update_count: number;
}

export interface ExchangeAnswer {
  actionStatus: string;
  updateCount: number;
  errorCode?: string;
  remarks?: string;
}

/**
 * Applies the holding exchange's answer to the copy row (C102): taken when it
 * is newer than the row, or the row has had no answer yet; an older or repeated
 * answer leaves the row as it is. A refusal is stored as `failed` with the
 * holding exchange's code in `remarks`.
 */
export async function applyExchangeAnswer(
  row: CopyRowKey,
  answer: ExchangeAnswer,
  executor: Pick<typeof db, 'update'> = db,
): Promise<{ action_id: string; action_type: string; action_status: string; update_count: number }> {
  const unchanged = {
    action_id: row.action_id,
    action_type: row.action_type,
    action_status: row.action_status,
    update_count: row.update_count,
  };
  const newer = answer.updateCount > row.update_count || row.action_status === EXCHANGE_REQUESTED_STATUS;
  if (!newer) return unchanged;

  const failed = answer.actionStatus === EXCHANGE_FAILED_STATUS;
  const remarks = failed
    ? [answer.errorCode, answer.remarks].filter(Boolean).join(': ') || null
    : null;
  const [updated] = await executor
    .update(item_actions)
    .set({
      action_status: answer.actionStatus,
      update_count: answer.updateCount,
      remarks,
      updated_at: new Date(),
    })
    .where(
      and(
        eq(item_actions.partition_network, row.partition_network),
        eq(item_actions.action_type, row.action_type),
        eq(item_actions.action_id, row.action_id),
        // Another answer may have landed since the row was read.
        eq(item_actions.update_count, row.update_count),
        eq(item_actions.action_status, row.action_status),
      ),
    )
    .returning({
      action_id: item_actions.action_id,
      action_type: item_actions.action_type,
      action_status: item_actions.action_status,
      update_count: item_actions.update_count,
    });
  return updated ?? unchanged;
}
