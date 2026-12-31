import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import z, {
  type ExchangeContact,
  type ExchangeStatusBlockSchema,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { ensureActionEventPartition } from '@dpg/database';
import { getCurrentApiBaseUrl } from '@/config';
import {
  buildActionEventPayload,
  insertActionEvent,
  type StoredActionEvent,
} from '@/utils/action_event_runtime';
import { BulkItemFailure } from '@/utils/bulk_runner';
import { dispatchActionNotifications } from '@/notifications/notify_actions';
import { EXCHANGE_FAILED_STATUS, applyExchangeAnswer } from '@/services/actions/exchange_copy';
import { copyRowInteraction, type ActionRow, type Interaction } from '@/services/actions/exchange_peer';
import { attachContactToEvent, itemContact, sealContact } from '@/services/actions/exchange_contact';

export type ExchangeStatusBlock = z.infer<typeof ExchangeStatusBlockSchema>;

export interface ExchangeStatusEntry {
  action_id: string;
  action_type: string;
  action_status: string;
  update_count: number;
  exchange?: ExchangeStatusBlock;
}

function sourceRef(row: ActionRow) {
  return {
    item_network: row.source_item_network,
    item_domain: row.source_item_domain,
    item_type: row.source_item_type,
    item_id: row.source_item_id,
    item_instance_url: row.source_item_instance_url,
  };
}

function targetRef(row: ActionRow) {
  return {
    item_network: row.target_item_network,
    item_domain: row.target_item_domain,
    item_type: row.target_item_type,
    item_id: row.target_item_id,
    item_instance_url: row.target_item_instance_url,
  };
}

function statusEvent(
  row: ActionRow,
  status: string,
  updateCount: number,
  interaction: Interaction | null,
  remarks: string | undefined,
  contact: ExchangeContact | undefined,
): StoredActionEvent {
  return {
    origin_instance_domain: getCurrentApiBaseUrl(),
    action_type: row.action_type,
    action_id: row.action_id,
    action_status: status,
    update_count: updateCount,
    source_item: sourceRef(row),
    target_item: targetRef(row),
    source_item_owner: row.source_item_owner,
    target_item_owner: row.target_item_owner,
    source_item_locations: [],
    target_item_locations: [],
    event_payload: {
      ...buildActionEventPayload({
        event_schema: interaction?.event_schema,
        action_status: status,
        remarks,
        context: {
          action_type: row.action_type,
          source_item: sourceRef(row),
          target_item: targetRef(row),
          requirements_snapshot: row.requirements_snapshot as Record<string, unknown>,
        },
      }),
      ...(contact ? { exchange_contact: sealContact(contact) } : {}),
    },
    remarks,
  };
}

export interface PeerStatus {
  status: string;
  updateCount: number;
  errorCode?: string;
  remarks?: string;
  contact?: ExchangeContact;
}

/**
 * Applies the holding exchange's status to a copy row (C102, E3). A newer
 * status is stored with its event (and the holding exchange's contact, sealed,
 * when the status reveals), the acting user is emailed unless it is a
 * cancellation, and the first reveal returns the acting user's own contact for
 * the Adapter to send on (C114).
 */
export async function applyPeerStatus(
  row: ActionRow,
  peer: string,
  input: PeerStatus,
  log: FastifyBaseLogger,
): Promise<ExchangeStatusEntry> {
  const unchanged = {
    action_id: row.action_id,
    action_type: row.action_type,
    action_status: row.action_status,
    update_count: row.update_count,
  };
  const failed = input.status === EXCHANGE_FAILED_STATUS;
  let interaction: Interaction | null = null;
  if (!failed) {
    interaction = await copyRowInteraction(row).catch((err: unknown) => {
      log.warn({ err, action_id: row.action_id }, 'copy row interaction not resolved; status applied without contact or email');
      return null;
    });
  }
  const reveals = interaction?.reveals_pii_on_status.includes(input.status) ?? false;
  const wasRevealed = interaction?.reveals_pii_on_status.includes(row.action_status) ?? false;
  const cancelled = interaction?.metric_categories?.cancel?.includes(input.status) ?? false;

  if (!failed) {
    // insertActionEvent files the event under the target's network when the
    // target looks local, else the source's: make sure both exist.
    await ensureActionEventPartition(db, row.source_item_network, row.action_type);
    if (row.target_item_network !== row.source_item_network) {
      await ensureActionEventPartition(db, row.target_item_network, row.action_type);
    }
  }
  const outcome = await db.transaction(async (tx) => {
    const result = await applyExchangeAnswer(
      row,
      { actionStatus: input.status, updateCount: input.updateCount, errorCode: input.errorCode, remarks: input.remarks },
      tx,
    );
    const applied = result.action_status !== row.action_status || result.update_count !== row.update_count;
    if (!applied || failed) return { result, applied, created: false };
    const created = await insertActionEvent(
      tx,
      statusEvent(row, result.action_status, result.update_count, interaction, input.remarks, reveals ? input.contact : undefined),
    );
    return { result, applied, created: created !== null };
  });
  if (!outcome.applied || failed) return outcome.result;

  if (outcome.created && !cancelled) {
    void dispatchActionNotifications(
      {
        lifecycle: 'status',
        actionType: row.action_type,
        actionId: row.action_id,
        status: outcome.result.action_status,
        updateCount: outcome.result.update_count,
        currentInstanceUrl: getCurrentApiBaseUrl(),
        source: {
          ownerUserId: row.source_item_owner,
          itemId: row.source_item_id,
          domain: row.source_item_domain,
          network: row.source_item_network,
          instanceUrl: row.source_item_instance_url,
        },
        // The holding exchange's owner is not one of this exchange's users.
        target: {
          ownerUserId: null,
          itemId: row.target_item_id,
          domain: row.target_item_domain,
          network: row.target_item_network,
          instanceUrl: row.target_item_instance_url,
        },
      },
      log,
    ).catch((err) => log.error({ err }, 'action notification dispatch failed'));
  }

  if (!reveals || wasRevealed) return outcome.result;
  const contact = await itemContact(sourceRef(row), log);
  if (!contact) return outcome.result;
  return {
    ...outcome.result,
    exchange: { peer, kind: 'contact', action_id: row.action_id, contact },
  };
}

/**
 * Stores the acting exchange's contact on a request this exchange holds (E3),
 * only while the request's status reveals; status and update count stay.
 */
export async function storeRequesterContact(
  row: ActionRow,
  interaction: Interaction,
  contact: ExchangeContact,
): Promise<ExchangeStatusEntry> {
  if (!interaction.reveals_pii_on_status.includes(row.action_status)) {
    throw new BulkItemFailure('CONTACT_NOT_REVEALED', 'Contact details are accepted only once the request status reveals them.');
  }
  const originInstance = getCurrentApiBaseUrl();
  if (!(await attachContactToEvent(row, originInstance, contact))) {
    await ensureActionEventPartition(db, row.target_item_network, row.action_type);
    await insertActionEvent(
      db,
      statusEvent(row, row.action_status, row.update_count, interaction, undefined, contact),
    );
  }
  return {
    action_id: row.action_id,
    action_type: row.action_type,
    action_status: row.action_status,
    update_count: row.update_count,
  };
}

/**
 * The block Adapter B sends to A after the record owner's response (C114):
 * the new status, and the owner's contact when it reveals.
 */
export function ownerResponseBlock(
  updated: { action_id: string; action_status: string; update_count: number },
  peer: string,
  contact: ExchangeContact | null,
): ExchangeStatusBlock {
  return {
    peer,
    kind: 'status',
    action_id: updated.action_id,
    action_status: updated.action_status,
    update_count: updated.update_count,
    ...(contact ? { contact } : {}),
  };
}

/** The record owner's contact for a response that reveals it, read before the status changes. */
export async function ownerContactFor(
  row: ActionRow,
  interaction: Interaction,
  status: string,
  log: FastifyBaseLogger,
): Promise<ExchangeContact | null> {
  return interaction.reveals_pii_on_status.includes(status) ? itemContact(targetRef(row), log) : null;
}
