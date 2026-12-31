import { and, eq } from 'drizzle-orm';
import z, {
  configNamesNetwork,
  getActionInteraction,
  UpdateActionStatusBodySchema,
  BulkUpdateActionStatusResponseSchema,
  BulkRequestErrorSchema,
} from '@dpg/schemas';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import {
  ensureActionEventPartition,
  item_actions,
} from '@dpg/database';
import { consent_record } from '@api/db/postgres/schema';
import { resolveConsentVersion } from '@/services/consent_version';
import { getCurrentApiBaseUrl, apiConfig } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import {
  buildActionEventPayload,
  fetchLocalItemSnapshot,
  insertActionEvent,
  isCurrentInstanceItem,
  mirrorActionEventToSourceInstance,
  validateActionEventPayload,
} from '@/utils/action_event_runtime';
import { runBulk, BulkItemFailure } from '@/utils/bulk_runner';
import { dispatchActionNotifications } from '@/notifications/notify_actions';
import {
  guardianActionGate,
  guardianBulkActionGate,
  guardianGateFailure,
  type BulkGateItem,
  type GateResult,
} from '@/services/guardian_action_gate';
import { guardianActionConsentRow, actionConsentRow } from '@/services/guardian_consent_rows';
import type { GuardianOtpLog } from '@/services/guardian_otp';
import { isExchangeAdapterCaller } from '@/utils/exchange_adapter_caller';
import { EXCHANGE_FAILED_STATUS, isExchangeCopyRow } from '@/services/actions/exchange_copy';
import {
  applyPeerStatus,
  ownerContactFor,
  ownerResponseBlock,
  storeRequesterContact,
  type ExchangeStatusEntry,
} from '@/services/actions/exchange_status';
import { copyRowInteraction, type ActionRow } from '@/services/actions/exchange_peer';
import { storedActionLookup } from '@/services/actions/exchange_lookup';

const BulkUpdateActionStatusBodySchema = z.array(z.unknown());

/**
 * Thrown inside the status-update transaction when the accept-consent row
 * cannot be written, so the status update rolls back with it (fail-closed — the
 * PII-revealing accept is not applied without a consent record).
 */
class ConsentWriteError extends Error {}

export const update_action_status: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/update-status',
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['action'],
      body: BulkUpdateActionStatusBodySchema,
      response: {
        200: BulkUpdateActionStatusResponseSchema,
        207: BulkUpdateActionStatusResponseSchema,
        422: BulkUpdateActionStatusResponseSchema,
        400: BulkRequestErrorSchema,
      },
    },
    handler: update_action_status_handler,
  });
};

/**
 * Pre-pass for the bulk update-status route (accept side): gate every row whose
 * accept reveals the caller's PII (the same `requiresReceiverConsent` condition
 * as the main loop) with one guardian OTP + one email instead of one per row,
 * mirroring perform_action's initiator-side pre-pass. Other rows fall back to
 * the per-item gate. The OTP is read from the first row carrying
 * `guardian_otp`. As in the single call, the accepting minor's own item is the
 * gate scope's *source* and the counterparty's item its *target*.
 */
async function buildBulkGuardianAcceptGate(
  items: unknown[],
  callerId: string,
  log: GuardianOtpLog,
): Promise<Map<number, GateResult>> {
  const gateItems: BulkGateItem[] = [];
  let otp: string | undefined;
  for (let index = 0; index < items.length; index++) {
    const parsed = UpdateActionStatusBodySchema.safeParse(items[index]);
    if (!parsed.success) continue;
    const body = parsed.data;
    if (!otp && body.guardian_otp) otp = body.guardian_otp;

    const [existingAction] = await db
      .select()
      .from(item_actions)
      .where(eq(item_actions.action_id, body.action_id))
      .limit(1);
    if (!existingAction) continue;
    // Only the accepting party (target item owner) is gated here.
    if (existingAction.target_item_owner !== callerId) continue;

    let interaction: ReturnType<typeof getActionInteraction>;
    try {
      const networkConfig = await getNetworkConfigById(existingAction.target_item_network);
      interaction = getActionInteraction(networkConfig, {
        actionType: existingAction.action_type,
        fromNetwork: existingAction.source_item_network,
        fromDomain: existingAction.source_item_domain,
        fromItemType: existingAction.source_item_type,
        toNetwork: existingAction.target_item_network,
        toDomain: existingAction.target_item_domain,
        toItemType: existingAction.target_item_type,
      }, storedActionLookup());
    } catch {
      continue; // the per-item handler surfaces the real INVALID_ACTION_EVENT
    }

    const cancelStatuses = interaction.metric_categories?.cancel ?? [];
    const isCancellation = cancelStatuses.includes(body.action_status);
    const requiresReceiverConsent =
      !isCancellation && interaction.reveals_pii_on_status.includes(body.action_status);
    if (!requiresReceiverConsent) continue;

    gateItems.push({
      index,
      wardUserId: callerId,
      network: existingAction.target_item_network,
      sourceDomain: existingAction.target_item_domain,
      actionType: existingAction.action_type,
      sourceItemId: existingAction.target_item_id,
      targetItemId: existingAction.source_item_id,
    });
  }
  if (gateItems.length === 0) return new Map();
  return guardianBulkActionGate({ items: gateItems, stage: 'accept', otp, log });
}

/**
 * A user's cancel of a copy row (R25-3). Checked as for a local cancel (source
 * owner, nothing answered yet) and handed to the Exchange Adapter to send to
 * the holding exchange; the row stays as it is until that exchange answers.
 * Any other status change, or a cancel not through the Adapter, is refused.
 */
async function prepareCancel(
  row: ActionRow,
  requestedStatus: string,
  callerId: string,
  request: FastifyRequest,
): Promise<ExchangeStatusEntry> {
  const notLocal = new BulkItemFailure(
    'EXCHANGE_ACTION_NOT_LOCAL',
    'This request was sent to another exchange; its status changes there.',
  );
  if (!(await isExchangeAdapterCaller(request))) throw notLocal;
  const interaction = await copyRowInteraction(row).catch(() => null);
  const cancelStatuses = interaction?.metric_categories?.cancel ?? [];
  if (!cancelStatuses.includes(requestedStatus) || row.action_status === EXCHANGE_FAILED_STATUS) throw notLocal;

  if (cancelStatuses.includes(row.action_status)) {
    throw new BulkItemFailure(
      'ACTION_CANCELLED',
      'This request was cancelled. Please refresh to see the latest status.',
    );
  }
  if (row.source_item_owner !== callerId) {
    throw new BulkItemFailure('NOT_SOURCE_ITEM_OWNER', 'A request may only be cancelled by the source item owner.');
  }
  if (row.update_count > 0) {
    throw new BulkItemFailure(
      'RECEIVER_ALREADY_ACTED',
      'Cannot cancel; the receiver has already responded to this request.',
    );
  }
  return {
    action_id: row.action_id,
    action_type: row.action_type,
    action_status: row.action_status,
    update_count: row.update_count,
    exchange: {
      peer: row.partition_network,
      kind: 'cancel',
      action_id: row.action_id,
      action_status: requestedStatus,
    },
  };
}

/**
 * Self-acted only: there is no on-behalf-of here, and the `item_actions` audit
 * columns are populated only at create time (by `/action/perform`). For
 * receiver responses (accept/reject/…) the caller must own the target item.
 * The exception is a cancellation (a status bucketed under
 * metric_categories.cancel): the source item owner withdrawing their own
 * request, allowed only while the receiver has not yet acted.
 */
export const update_action_status_handler = async (
  request: FastifyRequest<{ Body: unknown[] }>,
  reply: FastifyReply,
) => {
  const callerId = request.user.id;

  // Only a genuine batch (>1 row) within the bulk limit uses the one-OTP-per-
  // batch gate; an over-limit batch is left for runBulk to reject. If the
  // pre-pass errors, the per-item gate (still fail-closed) takes over.
  let batchGate: Map<number, GateResult> | undefined;
  if (request.body.length > 1 && request.body.length <= apiConfig.bulk_max_items) {
    try {
      batchGate = await buildBulkGuardianAcceptGate(request.body, callerId, request.log);
    } catch (err) {
      request.log.error(
        { err },
        'bulk guardian accept pre-pass failed; falling back to per-action gate',
      );
      batchGate = undefined;
    }
  }

  const outcome = await runBulk(
    request.body,
    async (raw, index) => {
      const parsed = UpdateActionStatusBodySchema.safeParse(raw);
      if (!parsed.success) {
        throw new BulkItemFailure(
          'INVALID_PAYLOAD',
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        );
      }
      const body = parsed.data;

      const [existingAction] = await db
        .select()
        .from(item_actions)
        .where(eq(item_actions.action_id, body.action_id))
        .limit(1);

      if (!existingAction) {
        throw new BulkItemFailure('ACTION_NOT_FOUND', 'Action does not exist on this instance');
      }

      // A copy row (an action on another exchange's record) changes only when
      // the Exchange Adapter brings the holding exchange's answer (C102).
      const copyRow = await isExchangeCopyRow(existingAction);
      // The other exchange the Adapter acts for on a request this exchange
      // holds: its cancel or its contact (C102 additions).
      let requesterPeer: string | null = null;
      if (body.exchange) {
        const notExchangeRow = new BulkItemFailure(
          'NOT_EXCHANGE_ROW',
          'Only the Exchange Adapter may apply another exchange\'s answer, and only to that exchange\'s action.',
        );
        if (!(await isExchangeAdapterCaller(request))) throw notExchangeRow;
        if (copyRow) {
          if (existingAction.partition_network !== body.exchange.peer) throw notExchangeRow;
          if (body.exchange.update_count === undefined) {
            throw new BulkItemFailure('INVALID_PAYLOAD', 'exchange.update_count: required for another exchange\'s status');
          }
          return applyPeerStatus(
            existingAction,
            body.exchange.peer,
            {
              status: body.action_status,
              updateCount: body.exchange.update_count,
              errorCode: body.exchange.error_code,
              remarks: body.remarks,
              contact: body.exchange.contact,
            },
            request.log,
          );
        }
        if (existingAction.source_item_network !== body.exchange.peer) throw notExchangeRow;
        requesterPeer = body.exchange.peer;
      } else if (copyRow) {
        return prepareCancel(existingAction, body.action_status, callerId, request);
      }

      let interaction: ReturnType<typeof getActionInteraction>;
      // An applicant from another exchange: their item is on that exchange,
      // never on this instance, whatever its instance URL says.
      let sourceFromExchange = false;
      try {
        const networkConfig = await getNetworkConfigById(existingAction.target_item_network);
        sourceFromExchange =
          storedActionLookup().foreignNetworksAsLocal === true &&
          !configNamesNetwork(networkConfig, existingAction.source_item_network);
        interaction = getActionInteraction(networkConfig, {
          actionType: existingAction.action_type,
          fromNetwork: existingAction.source_item_network,
          fromDomain: existingAction.source_item_domain,
          fromItemType: existingAction.source_item_type,
          toNetwork: existingAction.target_item_network,
          toDomain: existingAction.target_item_domain,
          toItemType: existingAction.target_item_type,
        }, storedActionLookup());
      } catch (err) {
        throw new BulkItemFailure(
          'INVALID_ACTION_EVENT',
          err instanceof Error ? err.message : 'Invalid action event',
        );
      }

      if (requesterPeer && !sourceFromExchange) {
        throw new BulkItemFailure(
          'NOT_EXCHANGE_ROW',
          'Only the Exchange Adapter may apply another exchange\'s answer, and only to that exchange\'s action.',
        );
      }
      if (requesterPeer && body.exchange?.contact) {
        if (body.action_status !== existingAction.action_status) {
          throw new BulkItemFailure('INVALID_PAYLOAD', 'action_status: must be the request\'s current status');
        }
        return storeRequesterContact(existingAction, interaction, body.exchange.contact);
      }

      // Cancellation is terminal for both parties, so the receiver cannot
      // "accept" an application the applicant already withdrew.
      const cancelStatuses = interaction.metric_categories?.cancel ?? [];
      if (cancelStatuses.includes(existingAction.action_status)) {
        throw new BulkItemFailure(
          'ACTION_CANCELLED',
          'This request was cancelled. Please refresh to see the latest status.',
        );
      }

      // A cancellation (any status under metric_categories.cancel) is driven
      // by the source item owner and allowed only while update_count === 0.
      // Withdrawal is de-escalation, so it is not gated on either side's
      // liveness. Every other transition is a receiver response.
      const isCancellation = cancelStatuses.includes(body.action_status);
      if (requesterPeer && !isCancellation) {
        throw new BulkItemFailure(
          'INVALID_ACTION_EVENT',
          'The Exchange Adapter may only cancel or add contact details to a request.',
        );
      }

      if (isCancellation) {
        // The Adapter acts for the source of this exchange request only; it
        // has checked the sending exchange's signature and agreement.
        if (!requesterPeer && existingAction.source_item_owner !== callerId) {
          throw new BulkItemFailure(
            'NOT_SOURCE_ITEM_OWNER',
            'A request may only be cancelled by the source item owner.',
          );
        }
        if (existingAction.update_count > 0) {
          throw new BulkItemFailure(
            'RECEIVER_ALREADY_ACTED',
            'Cannot cancel; the receiver has already responded to this request.',
          );
        }
      } else {
        if (existingAction.target_item_owner !== callerId) {
          throw new BulkItemFailure(
            'NOT_TARGET_ITEM_OWNER',
            'update-status may only be called by the target item owner.',
          );
        }

        const targetSnapshot = await fetchLocalItemSnapshot(db, {
          item_network: existingAction.target_item_network,
          item_domain: existingAction.target_item_domain,
          item_type: existingAction.target_item_type,
          item_id: existingAction.target_item_id,
          item_instance_url: existingAction.target_item_instance_url,
        });
        if (!targetSnapshot || targetSnapshot.lifecycle_status !== 'live') {
          throw new BulkItemFailure(
            'PROFILE_NOT_LIVE',
            'target_item is not live; status updates blocked',
          );
        }

        if (
          !sourceFromExchange &&
          isCurrentInstanceItem({
            item_network: existingAction.source_item_network,
            item_domain: existingAction.source_item_domain,
            item_type: existingAction.source_item_type,
            item_id: existingAction.source_item_id,
            item_instance_url: existingAction.source_item_instance_url,
          })
        ) {
          const sourceSnap = await fetchLocalItemSnapshot(db, {
            item_network: existingAction.source_item_network,
            item_domain: existingAction.source_item_domain,
            item_type: existingAction.source_item_type,
            item_id: existingAction.source_item_id,
            item_instance_url: existingAction.source_item_instance_url,
          });
          if (!sourceSnap || sourceSnap.lifecycle_status !== 'live') {
            throw new BulkItemFailure(
              'PROFILE_NOT_LIVE',
              'source_item is not live; status updates blocked',
            );
          }
        }
      }

      // A cancellation is never a PII reveal, so it is not consent-gated even
      // if a network lists a cancel status in reveals_pii_on_status.
      const requiresReceiverConsent =
        !isCancellation && interaction.reveals_pii_on_status.includes(body.action_status);

      // U18 guardian gate, scoped to the accept / PII-reveal stage only. The
      // party gated is the accepting one (already checked to own the target
      // item), so the minor's own item is the gate's *source* and the other
      // party's the *target*, taken from the DB row. A minor initiator is gated
      // at perform. Adults and ungated domains resolve `not_required`.
      let guardianGate: GateResult = { status: 'not_required' };
      if (requiresReceiverConsent) {
        // In a bulk submit the pre-pass already produced this row's result.
        guardianGate =
          batchGate?.get(index) ??
          (await guardianActionGate({
            wardUserId: callerId,
            network: existingAction.target_item_network,
            sourceDomain: existingAction.target_item_domain,
            actionType: existingAction.action_type,
            sourceItemId: existingAction.target_item_id,
            targetItemId: existingAction.source_item_id,
            stage: 'accept',
            // Self-acted only, so the external-channel block does not apply.
            // If on-behalf is ever added here, pass the real channel so minors
            // are blocked.
            channel: 'self',
            otp: body.guardian_otp,
            log: request.log,
          }));

        // A per-item BulkItemFailure, never a mid-loop reply.send: runBulk
        // continues with later items, which would commit underneath a
        // whole-batch status that hides them.
        const guardianGateFail = guardianGateFailure(guardianGate);
        if (guardianGateFail) throw guardianGateFail;
      }

      // The record owner answering a request from another exchange (R24-2):
      // every response needs the exchange_accept statement, not only a reveal.
      const exchangeResponse = sourceFromExchange && !isCancellation;
      const consentStage = exchangeResponse ? 'exchange_accept' : 'accept';
      const needsConsent = requiresReceiverConsent || exchangeResponse;

      if (needsConsent && !body.consent?.acknowledged) {
        throw new BulkItemFailure(
          'CONSENT_REQUIRED',
          exchangeResponse
            ? 'Consent to respond to a request from another exchange is required.'
            : 'Receiver consent acknowledgment required to transition to this status.',
        );
      }

      let exchangeAcceptVersion: number | null = null;
      if (exchangeResponse) {
        exchangeAcceptVersion = await resolveConsentVersion({
          network: existingAction.target_item_network,
          brand: body.consent?.brand,
          category: 'action',
          actionType: existingAction.action_type,
          stage: 'exchange_accept',
        });
        if (exchangeAcceptVersion === null) {
          throw new BulkItemFailure(
            'CONSENT_VERSION_UNCONFIGURED',
            `exchange_accept consent is not configured for ${existingAction.action_type}.`,
          );
        }
      }

      // Adapter B sends the answer on to the requesting exchange: the status,
      // and the owner's contact when it reveals (C114). Read before anything
      // is changed, so a failure here changes nothing.
      const forAdapter = exchangeResponse && (await isExchangeAdapterCaller(request));
      const ownerContact = forAdapter
        ? await ownerContactFor(existingAction, interaction, body.action_status, request.log)
        : null;

      if (needsConsent && body.consent?.acknowledged) {
        request.log.info(
          {
            side: 'receiver',
            action_id: body.action_id,
            action_status: body.action_status,
            consent_version: body.consent.version,
          },
          'consent recorded',
        );
      }

      const eventPayload = buildActionEventPayload({
        event_schema: interaction.event_schema,
        action_status: body.action_status,
        remarks: body.remarks,
        consent: body.consent,
        context: {
          action_type: existingAction.action_type,
          source_item: {
            item_network: existingAction.source_item_network,
            item_domain: existingAction.source_item_domain,
            item_type: existingAction.source_item_type,
            item_id: existingAction.source_item_id,
            item_instance_url: existingAction.source_item_instance_url,
          },
          target_item: {
            item_network: existingAction.target_item_network,
            item_domain: existingAction.target_item_domain,
            item_type: existingAction.target_item_type,
            item_id: existingAction.target_item_id,
            item_instance_url: existingAction.target_item_instance_url,
          },
          requirements_snapshot: existingAction.requirements_snapshot as Record<string, unknown>,
        },
      });

      try {
        validateActionEventPayload(interaction.event_schema, eventPayload);
      } catch (err) {
        throw new BulkItemFailure(
          'INVALID_ACTION_EVENT',
          err instanceof Error ? err.message : 'Invalid action event',
        );
      }

      try {
        await ensureActionEventPartition(
          db,
          existingAction.target_item_network,
          existingAction.action_type,
        );
      } catch (err) {
        request.log.error(
          { err, index, action_id: existingAction.action_id, action_type: existingAction.action_type },
          'Failed to ensure action event partition',
        );
        throw new BulkItemFailure('PARTITION_SETUP_FAILED', 'Failed to prepare storage for action event');
      }

      // Optimistic concurrency: write only if update_count still matches what
      // was read. Source and target owners can both write (cancel vs accept),
      // so the loser gets ACTION_CONFLICT.
      //
      // Status update and accept-consent row share one transaction, so the
      // PII-revealing accept is never applied without a consent record. The
      // action event is emitted only after commit.
      const nextUpdateCount = existingAction.update_count + 1;
      const txOutcome = await db
        .transaction(async (tx) => {
          const [row] = await tx
            .update(item_actions)
            .set({
              action_status: body.action_status,
              update_count: nextUpdateCount,
              remarks: body.remarks ?? existingAction.remarks,
              updated_at: new Date(),
            })
            .where(
              and(
                eq(item_actions.action_id, existingAction.action_id),
                eq(item_actions.update_count, existingAction.update_count),
              ),
            )
            .returning({
              action_id: item_actions.action_id,
              action_type: item_actions.action_type,
              action_status: item_actions.action_status,
              update_count: item_actions.update_count,
              source_item_network: item_actions.source_item_network,
              source_item_domain: item_actions.source_item_domain,
              source_item_type: item_actions.source_item_type,
              source_item_id: item_actions.source_item_id,
              source_item_instance_url: item_actions.source_item_instance_url,
              source_item_owner: item_actions.source_item_owner,
              target_item_network: item_actions.target_item_network,
              target_item_domain: item_actions.target_item_domain,
              target_item_type: item_actions.target_item_type,
              target_item_id: item_actions.target_item_id,
              target_item_instance_url: item_actions.target_item_instance_url,
              target_item_owner: item_actions.target_item_owner,
              remarks: item_actions.remarks,
            });

          if (!row) return { kind: 'conflict' as const };

          if (needsConsent && body.consent?.acknowledged) {
            // Version derived server-side from the loaded consent config, never
            // trusted from the client.
            const acceptVersion =
              exchangeAcceptVersion ??
              (await resolveConsentVersion({
                network: row.target_item_network,
                brand: body.consent.brand,
                category: 'action',
                actionType: row.action_type,
                stage: 'accept',
              }));
            if (acceptVersion === null) {
              throw new ConsentWriteError(
                `accept consent version not configured for ${row.action_type}`,
              );
            }
            try {
              await tx.insert(consent_record).values(actionConsentRow({
                actionType: row.action_type,
                actionStage: consentStage,
                ...(exchangeResponse ? { exchange: row.source_item_network } : {}),
                userId: callerId,
                itemId: row.target_item_id,
                actionId: body.action_id,
                network: row.target_item_network,
                brand: body.consent.brand ?? null,
                documentVersion: acceptVersion,
                source: 'action',
              }));
            } catch (err) {
              throw new ConsentWriteError(
                err instanceof Error ? err.message : 'consent write failed',
              );
            }
          }

          // Guardian accept-consent, only after a verified guardian OTP for
          // this accept. Same shape and fail-closed behaviour as the adult row
          // above, with `source:'guardian'` and the u18 metadata tag. Action
          // statements have no u18 variant, so the version comes from the
          // same resolver.
          if (guardianGate.status === 'verified') {
            const guardianVersion = await resolveConsentVersion({
              network: row.target_item_network,
              category: 'action',
              actionType: row.action_type,
              stage: consentStage,
            });
            if (guardianVersion === null) {
              throw new ConsentWriteError(
                `guardian accept consent version not configured for ${row.action_type}`,
              );
            }
            try {
              await tx.insert(consent_record).values(guardianActionConsentRow({
                actionType: row.action_type,
                actionStage: consentStage,
                ...(exchangeResponse ? { exchange: row.source_item_network } : {}),
                userId: callerId,
                itemId: row.target_item_id,
                actionId: body.action_id,
                network: row.target_item_network,
                brand: body.consent?.brand ?? null,
                documentVersion: guardianVersion,
              }));
            } catch (err) {
              throw new ConsentWriteError(
                err instanceof Error ? err.message : 'guardian consent write failed',
              );
            }
          }

          return { kind: 'ok' as const, updatedAction: row };
        })
        .catch((err: unknown) => {
          if (err instanceof ConsentWriteError) return { kind: 'consentFailed' as const };
          throw err;
        });

      if (txOutcome.kind === 'conflict') {
        throw new BulkItemFailure(
          'ACTION_CONFLICT',
          'This request was updated by someone else; reload and try again.',
        );
      }
      if (txOutcome.kind === 'consentFailed') {
        throw new BulkItemFailure(
          'CONSENT_WRITE_FAILED',
          'Failed to record consent; the status change was not applied.',
        );
      }
      const updatedAction = txOutcome.updatedAction;

      const targetItemSnapshot = await fetchLocalItemSnapshot(db, {
        item_network: updatedAction.target_item_network,
        item_domain: updatedAction.target_item_domain,
        item_type: updatedAction.target_item_type,
        item_id: updatedAction.target_item_id,
        item_instance_url: updatedAction.target_item_instance_url,
      });
      const sourceItemSnapshot =
        !sourceFromExchange && updatedAction.source_item_instance_url === getCurrentApiBaseUrl()
          ? await fetchLocalItemSnapshot(db, {
              item_network: updatedAction.source_item_network,
              item_domain: updatedAction.source_item_domain,
              item_type: updatedAction.source_item_type,
              item_id: updatedAction.source_item_id,
              item_instance_url: updatedAction.source_item_instance_url,
            })
          : null;

      const storedEvent = {
        origin_instance_domain: getCurrentApiBaseUrl(),
        action_type: updatedAction.action_type,
        action_id: updatedAction.action_id,
        action_status: updatedAction.action_status,
        update_count: updatedAction.update_count,
        source_item: {
          item_network: updatedAction.source_item_network,
          item_domain: updatedAction.source_item_domain,
          item_type: updatedAction.source_item_type,
          item_id: updatedAction.source_item_id,
          item_instance_url: updatedAction.source_item_instance_url,
        },
        target_item: {
          item_network: updatedAction.target_item_network,
          item_domain: updatedAction.target_item_domain,
          item_type: updatedAction.target_item_type,
          item_id: updatedAction.target_item_id,
          item_instance_url: updatedAction.target_item_instance_url,
        },
        source_item_owner: updatedAction.source_item_owner ?? sourceItemSnapshot?.created_by ?? null,
        target_item_owner: updatedAction.target_item_owner ?? targetItemSnapshot?.created_by ?? null,
        source_item_locations: sourceItemSnapshot?.item_locations ?? [],
        target_item_locations: targetItemSnapshot?.item_locations ?? [],
        event_payload: eventPayload,
        remarks: body.remarks,
      };

      // Accept-consent is recorded inside the status-update transaction above
      // (fail-closed), so the event below is emitted only after it committed.
      const createdEvent = await insertActionEvent(db, storedEvent);
      void mirrorActionEventToSourceInstance(storedEvent, request.log);

      // No email for a cancellation: it must not reuse the receiver-response
      // copy, and no cancellation copy exists yet.
      if (createdEvent && !isCancellation) {
        void dispatchActionNotifications(
          {
            lifecycle: 'status',
            actionType: updatedAction.action_type,
            actionId: updatedAction.action_id,
            status: updatedAction.action_status,
            updateCount: updatedAction.update_count,
            currentInstanceUrl: getCurrentApiBaseUrl(),
            source: {
              // The requesting user of another exchange is a reference, not one of this exchange's users (R25-6).
              ownerUserId: sourceFromExchange ? null : storedEvent.source_item_owner,
              itemId: updatedAction.source_item_id,
              domain: updatedAction.source_item_domain,
              network: updatedAction.source_item_network,
              instanceUrl: updatedAction.source_item_instance_url,
            },
            target: {
              ownerUserId: storedEvent.target_item_owner,
              itemId: updatedAction.target_item_id,
              domain: updatedAction.target_item_domain,
              network: updatedAction.target_item_network,
              instanceUrl: updatedAction.target_item_instance_url,
            },
          },
          request.log,
        ).catch((err) =>
          request.log.error({ err }, 'action notification dispatch failed'),
        );
      }

      return {
        action_id: updatedAction.action_id,
        action_type: updatedAction.action_type,
        action_status: updatedAction.action_status,
        update_count: updatedAction.update_count,
        ...(forAdapter
          ? { exchange: ownerResponseBlock(updatedAction, updatedAction.source_item_network, ownerContact) }
          : {}),
      };
    },
    {
      okStatus: 200,
      maxItems: apiConfig.bulk_max_items,
      onUnexpectedError: (err, index) =>
        request.log.error({ err, index }, 'bulk update-status unexpected error'),
    },
  );

  if (outcome.requestError) {
    return reply.code(400).send({
      error: outcome.requestError.code,
      message: outcome.requestError.message,
    });
  }

  return reply.code(outcome.httpStatus!).send({
    results: outcome.results,
    summary: outcome.summary,
  });
};
