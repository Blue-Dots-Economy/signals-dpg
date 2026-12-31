import { and, eq, sql } from 'drizzle-orm';
import { getActionInteraction, PatchActionsEntrySchema, UpdateActionStatusBodySchema } from '@dpg/schemas';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { ensureActionEventPartition, item_actions } from '@dpg/database';
import { recordConsent, type LedgerContext } from '@/services/consent/ledger';
import { accountConsentWithdrawn, CONSENT_WITHDRAWN } from '@/services/consent/account_consent_gate';
import { resolveConsentVersion } from '@/services/consent_version';
import { getCurrentApiBaseUrl, apiConfig } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import {
  buildActionEventPayload,
  fetchLocalItemSnapshot,
  insertActionEvent,
  isCurrentInstanceItem,
  validateActionEventPayload,
} from '@/utils/action_event_runtime';
import { runBulk, BulkItemFailure, type BulkOutcome } from '@/utils/bulk_runner';
import { dispatchActionNotifications } from '@/notifications/notify_actions';
import {
  guardianActionGate,
  guardianBulkActionGate,
  guardianGateFailure,
  type BulkGateItem,
  type GateResult,
} from '@/services/guardian_action_gate';
import { guardianActionConsentRow, actionConsentRow } from '@/services/guardian_consent_rows';
import type { DbOrTx } from '@/services/db_types';
import { assertStatusDefined, cancelStatusesOf, mayAnswerWith } from './status_order';

export type ActionRow = typeof item_actions.$inferSelect;

/** Which party of the action a status change is made for. */
export type PartySide = 'source' | 'target';

/** The account of the party the caller acts for, or that entry's error. */
export type PartyCheck = { ok: true; userId: string } | { ok: false; failure: BulkItemFailure };

export type ChangedActionStatus = {
  action_id: string;
  action_type: string;
  action_status: string;
  update_count: number;
  version: number;
};

export type StatusChangeOptions = {
  /**
   * Whether the caller may act for `side` of `action`: a cancellation is the
   * source party's, every other change the target party's.
   */
  resolveParty: (action: ActionRow, side: PartySide) => Promise<PartyCheck>;
  /**
   * The error for an action the caller may not see at all, checked before
   * anything about its state is answered; `null` when it is visible.
   */
  hiddenFrom?: (action: ActionRow) => Promise<BulkItemFailure | null>;
  /** `external` for an org acting for the person: U18 accepts are blocked there. */
  channel: 'self' | 'external';
  /** `updated_by` of the change. */
  actor: string;
  /** Who records the accept consent in the ledger (`requestLedgerContext`). */
  consentContext?: LedgerContext;
  log: FastifyBaseLogger;
  /** Refuse unknown keys in an entry (`acting_as_user_id` on `/actions/status-changes`) as `INVALID_PAYLOAD`. */
  strictEntries?: boolean;
  /** `status`: entries name the new status `status` (`PATCH /actions`), always strict; default `action_status`. */
  entryShape?: 'action_status' | 'status';
  /**
   * A change to the status the action already has succeeds unchanged, with no
   * write and no event, when the side is the caller's. For a caller that
   * repeats a call it got no answer to (#1266).
   */
  repeatSucceeds?: boolean;
  /** Place of `items[0]` in the caller's own list, for the logs, when it sends its entries one at a time. */
  firstIndex?: number;
  /** `request.guardian_approved`: the guardian already approved this request. */
  guardianApproved?: boolean;
  /** Runs inside the status write's transaction after the change, e.g. to store an idempotent response. */
  inTransaction?: (tx: DbOrTx, changed: ChangedActionStatus) => Promise<void>;
};

/**
 * Thrown inside the status-update transaction when the accept-consent row
 * cannot be written, so the status update rolls back with it (fail-closed — the
 * PII-revealing accept is not applied without a consent record).
 */
class ConsentWriteError extends Error {}

/**
 * Pre-pass for a batch (accept side): gate every row whose accept reveals the
 * party's PII (the same `requiresReceiverConsent` condition as the main loop)
 * with one guardian OTP + one email instead of one per row, mirroring the
 * initiator-side pre-pass. Other rows fall back to the per-item gate. The OTP
 * is read from the first row carrying `guardian_otp`. As in the single call,
 * the accepting minor's own item is the gate scope's *source* and the
 * counterparty's item its *target*.
 */
async function buildBulkGuardianAcceptGate(
  items: unknown[],
  options: StatusChangeOptions,
): Promise<Map<number, GateResult>> {
  const gateItems: BulkGateItem[] = [];
  let otp: string | undefined;
  for (let index = 0; index < items.length; index++) {
    const parsed = entrySchema(options).safeParse(items[index]);
    if (!parsed.success) continue;
    const body = parsed.data;
    if (!otp && body.guardian_otp) otp = body.guardian_otp;

    const existingAction = await readAction(body.action_id);
    if (!existingAction) continue;

    // A lookup error is left for the per-item handler's INVALID_ACTION_EVENT.
    const interaction = await actionInteraction(existingAction).catch(() => null);
    if (!interaction || !revealsReceiverPii(interaction, body.action_status)) continue;
    // Refused below, so it must not cause a guardian code.
    if (!mayAnswerWith(interaction, existingAction.action_status, body.action_status)) continue;

    // Only the accepting party (the target side) is gated here.
    const party = await options.resolveParty(existingAction, 'target');
    if (!party.ok) continue;

    gateItems.push({
      index,
      ownerUserId: party.userId,
      network: existingAction.target_item_network,
      sourceDomain: existingAction.target_item_domain,
      actionType: existingAction.action_type,
      sourceItemId: existingAction.target_item_id,
      targetItemId: existingAction.source_item_id,
    });
  }
  if (gateItems.length === 0) return new Map();
  return guardianBulkActionGate({
    items: gateItems,
    stage: 'accept',
    otp,
    log: options.log,
    guardianApproved: options.guardianApproved,
  });
}

/**
 * Changes the status of each action in `items` (entries carry `action_id`),
 * best-effort per item, for the `/actions` status routes; the caller decides
 * who may act for a party.
 *
 * For receiver responses (accept/reject/…) the caller must act for the target
 * item. The exception is a cancellation (`cancelStatusesOf`): the source party
 * withdrawing their own request, allowed only while the receiver has not yet
 * acted. The order of the receiver's answers is `mayAnswerWith`.
 */
export async function changeActionStatuses(
  items: unknown[],
  options: StatusChangeOptions,
): Promise<BulkOutcome<ChangedActionStatus>> {
  const { log, firstIndex = 0 } = options;

  // Only a genuine batch (>1 row) within the bulk limit uses the one-OTP-per-
  // batch gate; an over-limit batch is left for runBulk to reject. If the
  // pre-pass errors, the per-item gate (still fail-closed) takes over. Skipped
  // on an external channel, where the per-item gate blocks a minor instead.
  let batchGate: Map<number, GateResult> | undefined;
  if (items.length > 1 && items.length <= apiConfig.bulk_max_items && options.channel === 'self') {
    try {
      batchGate = await buildBulkGuardianAcceptGate(items, options);
    } catch (err) {
      log.error(
        { err },
        'bulk guardian accept pre-pass failed; falling back to per-action gate',
      );
      batchGate = undefined;
    }
  }

  return runBulk(
    items,
    async (raw, index): Promise<ChangedActionStatus> => {
      const body = parseStatusEntry(raw, options);
      const existingAction = await loadVisibleAction(body.action_id, options);
      // Checked here for a clear answer, and again at the write.
      if (body.version !== undefined && body.version !== existingAction.version) {
        throw new BulkItemFailure('ACTION_CONFLICT', 'This request was updated by someone else; reload and try again.');
      }
      const interaction = await actionInteractionOrFail(existingAction);

      // A cancellation is driven by the source party and allowed only while update_count === 0.
      // Withdrawal is de-escalation, so it is not gated on either side's
      // liveness. Every other transition is a receiver response.
      const cancelStatuses = cancelStatusesOf(interaction);
      const isCancellation = cancelStatuses.includes(body.action_status);
      const partySide: PartySide = isCancellation ? 'source' : 'target';

      if (options.repeatSucceeds && existingAction.action_status === body.action_status) {
        const own = await options.resolveParty(existingAction, partySide);
        if (own.ok) {
          if (options.channel === 'external') await assertExternalSideAllowed(existingAction, partySide, options.log);
          return changedOf(existingAction);
        }
      }

      assertStatusDefined(interaction, body.action_status);

      // Cancellation is terminal for both parties, so the receiver cannot
      // "accept" an application the applicant already withdrew.
      if (cancelStatuses.includes(existingAction.action_status)) {
        throw new BulkItemFailure(
          'ACTION_CANCELLED',
          'This request was cancelled. Please refresh to see the latest status.',
        );
      }

      const party = await options.resolveParty(existingAction, partySide);
      if (!party.ok) throw party.failure;
      const partyUserId = party.userId;

      // An org may not act FOR a minor, at any status: the external-channel
      // gate on the side the org acts for (a minor's profile, or an owner of
      // unknown age, as on create). The other side may be a minor's profile:
      // an org holding a job posting still answers a minor's application.
      if (options.channel === 'external') await assertExternalSideAllowed(existingAction, partySide, options.log);

      if (isCancellation) {
        assertCancellable(existingAction);
      } else {
        if (!mayAnswerWith(interaction, existingAction.action_status, body.action_status)) {
          throw new BulkItemFailure(
            'INVALID_STATUS_TRANSITION',
            'This request cannot move to that status from the one it has. Please refresh to see the latest status.',
          );
        }
        await assertMayRespond(existingAction, partyUserId);
      }

      const requiresReceiverConsent = revealsReceiverPii(interaction, body.action_status);

      // U18 guardian gate, scoped to the accept / PII-reveal stage only. The
      // party gated is the accepting one (the target side), so the minor's own
      // item is the gate's *source* and the other party's the *target*, taken
      // from the DB row. A minor initiator is gated at perform. Adults and
      // ungated domains resolve `not_required`.
      const guardianGate: GateResult = requiresReceiverConsent
        ? await receiverGuardianGate(existingAction, body, partyUserId, batchGate?.get(index), options)
        : { status: 'not_required' };

      if (requiresReceiverConsent) assertReceiverConsent(body, log);

      const eventPayload = buildActionEventPayload({
        event_schema: interaction.event_schema,
        action_status: body.action_status,
        remarks: body.remarks,
        consent: body.consent,
        context: {
          action_type: existingAction.action_type,
          source_item: itemRefOf(existingAction, 'source'),
          target_item: itemRefOf(existingAction, 'target'),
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
        log.error(
          { err, index: firstIndex + index, action_id: existingAction.action_id, action_type: existingAction.action_type },
          'Failed to ensure action event partition',
        );
        throw new BulkItemFailure('PARTITION_SETUP_FAILED', 'Failed to prepare storage for action event');
      }

      const updatedAction = await writeStatusChange(existingAction, body, {
        requiresReceiverConsent,
        guardianVerified: guardianGate.status === 'verified',
        partyUserId,
        options,
      });

      await emitStatusChanged(updatedAction, body, eventPayload, isCancellation, log);

      return changedOf(updatedAction);
    },
    {
      okStatus: 200,
      maxItems: apiConfig.bulk_max_items,
      onUnexpectedError: (err, index) =>
        log.error({ err, index: firstIndex + index }, 'bulk update-status unexpected error'),
    },
  );
}

/**
 * Whether moving to `status` reveals the receiver's PII, so needs their consent.
 * A cancellation is never a PII reveal, even if a network lists a cancel status
 * in reveals_pii_on_status.
 */
function revealsReceiverPii(interaction: ActionInteraction, status: string): boolean {
  return !cancelStatusesOf(interaction).includes(status) && interaction.reveals_pii_on_status.includes(status);
}

type StatusBody = ReturnType<typeof UpdateActionStatusBodySchema.parse>;
type ActionInteraction = ReturnType<typeof getActionInteraction>;
type EventPayload = ReturnType<typeof buildActionEventPayload>;

/** One entry of the batch, validated; a bad entry is `INVALID_PAYLOAD`. */
/** The entry schema for `options`; every shape parses to the `action_status` form. */
function entrySchema(options: StatusChangeOptions) {
  if (options.entryShape === 'status') {
    return PatchActionsEntrySchema.transform(({ status, ...rest }): StatusBody => ({ ...rest, action_status: status }));
  }
  return options.strictEntries === true ? UpdateActionStatusBodySchema.strict() : UpdateActionStatusBodySchema;
}

function parseStatusEntry(raw: unknown, options: StatusChangeOptions): StatusBody {
  const parsed = entrySchema(options).safeParse(raw);
  if (!parsed.success) {
    throw new BulkItemFailure(
      'INVALID_PAYLOAD',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  return parsed.data;
}

async function readAction(actionId: string): Promise<ActionRow | undefined> {
  const [row] = await db
    .select()
    .from(item_actions)
    .where(eq(item_actions.action_id, actionId))
    .limit(1);
  return row;
}

/** The action row, refused when it is missing or hidden from the caller. */
async function loadVisibleAction(actionId: string, options: StatusChangeOptions): Promise<ActionRow> {
  const existingAction = await readAction(actionId);
  if (!existingAction) {
    throw new BulkItemFailure('ACTION_NOT_FOUND', 'Action does not exist on this instance');
  }
  const hidden = await options.hiddenFrom?.(existingAction);
  if (hidden) throw hidden;
  return existingAction;
}

/** The network's interaction rule for the action's type and item pair. */
async function actionInteraction(action: ActionRow): Promise<ActionInteraction> {
  const networkConfig = await getNetworkConfigById(action.target_item_network);
  return getActionInteraction(networkConfig, {
    actionType: action.action_type,
    fromNetwork: action.source_item_network,
    fromDomain: action.source_item_domain,
    fromItemType: action.source_item_type,
    toNetwork: action.target_item_network,
    toDomain: action.target_item_domain,
    toItemType: action.target_item_type,
  });
}

/** As `actionInteraction`, with a lookup error as `INVALID_ACTION_EVENT`. */
async function actionInteractionOrFail(action: ActionRow): Promise<ActionInteraction> {
  try {
    return await actionInteraction(action);
  } catch (err) {
    throw new BulkItemFailure(
      'INVALID_ACTION_EVENT',
      err instanceof Error ? err.message : 'Invalid action event',
    );
  }
}

/** The action's `side` item reference, as event and snapshot calls take it. */
function itemRefOf(action: ActionRow, side: PartySide) {
  return side === 'source'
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
}

/** A source withdrawal is allowed only while the receiver has not acted. */
function assertCancellable(action: ActionRow): void {
  if (action.update_count > 0) {
    throw new BulkItemFailure(
      'RECEIVER_ALREADY_ACTED',
      'Cannot cancel; the receiver has already responded to this request.',
    );
  }
}

/**
 * A receiver response needs the party's terms and privacy consent in place and
 * both items live. Withdrawn terms or privacy stop responses until given again
 * (#1061 §2g); cancelling a request stays possible.
 */
async function assertMayRespond(action: ActionRow, partyUserId: string): Promise<void> {
  if (await accountConsentWithdrawn(partyUserId, action.target_item_network)) {
    throw new BulkItemFailure('CONSENT_REQUIRED', CONSENT_WITHDRAWN.message);
  }
  await assertPartiesLive(action);
}

/** A receiver response needs the target item, and a local source item, live. */
async function assertPartiesLive(action: ActionRow): Promise<void> {
  const targetSnapshot = await fetchLocalItemSnapshot(db, itemRefOf(action, 'target'));
  if (targetSnapshot?.lifecycle_status !== 'live') {
    throw new BulkItemFailure(
      'PROFILE_NOT_LIVE',
      'target_item is not live; status updates blocked',
    );
  }

  const sourceRef = itemRefOf(action, 'source');
  if (!isCurrentInstanceItem(sourceRef)) return;
  const sourceSnap = await fetchLocalItemSnapshot(db, sourceRef);
  if (sourceSnap?.lifecycle_status !== 'live') {
    throw new BulkItemFailure(
      'PROFILE_NOT_LIVE',
      'source_item is not live; status updates blocked',
    );
  }
}

/**
 * The guardian gate for the accepting party. In a bulk submit the pre-pass
 * already produced this row's result (`batchResult`).
 */
async function receiverGuardianGate(
  action: ActionRow,
  body: StatusBody,
  partyUserId: string,
  batchResult: GateResult | undefined,
  options: StatusChangeOptions,
): Promise<GateResult> {
  const guardianGate =
    batchResult ??
    (await guardianActionGate({
      ownerUserId: partyUserId,
      network: action.target_item_network,
      sourceDomain: action.target_item_domain,
      actionType: action.action_type,
      sourceItemId: action.target_item_id,
      targetItemId: action.source_item_id,
      stage: 'accept',
      // An org acting for the person is the external channel, where a
      // minor's accept is blocked.
      channel: options.channel,
      otp: body.guardian_otp,
      log: options.log,
      guardianApproved: options.guardianApproved,
    }));

  // A per-item BulkItemFailure, never a mid-loop reply.send: runBulk
  // continues with later items, which would commit underneath a
  // whole-batch status that hides them.
  const guardianGateFail = guardianGateFailure(guardianGate);
  if (guardianGateFail) throw guardianGateFail;
  return guardianGate;
}

/** A PII-revealing transition needs the receiver's acknowledged consent. */
function assertReceiverConsent(body: StatusBody, log: FastifyBaseLogger): void {
  if (!body.consent?.acknowledged) {
    throw new BulkItemFailure(
      'CONSENT_REQUIRED',
      'Receiver consent acknowledgment required to transition to this status.',
    );
  }
  log.info(
    {
      side: 'receiver',
      action_id: body.action_id,
      action_status: body.action_status,
      consent_version: body.consent.version,
    },
    'consent recorded',
  );
}

type UpdatedAction = ChangedActionStatus & {
  source_item_network: string;
  source_item_domain: string;
  source_item_type: string;
  source_item_id: string;
  source_item_instance_url: string;
  source_item_owner: string | null;
  target_item_network: string;
  target_item_domain: string;
  target_item_type: string;
  target_item_id: string;
  target_item_instance_url: string;
  target_item_owner: string | null;
  remarks: string | null;
};

/**
 * Writes the status change with its consent rows in one transaction.
 *
 * Optimistic concurrency: write only if update_count still matches what was
 * read. Source and target parties can both write (cancel vs accept), so the
 * loser gets ACTION_CONFLICT.
 *
 * Status update and accept-consent row share one transaction, so the
 * PII-revealing accept is never applied without a consent record. The action
 * event is emitted only after commit.
 */
async function writeStatusChange(
  existingAction: ActionRow,
  body: StatusBody,
  ctx: {
    requiresReceiverConsent: boolean;
    guardianVerified: boolean;
    partyUserId: string;
    options: StatusChangeOptions;
  },
): Promise<UpdatedAction> {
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
          updated_by: ctx.options.actor,
          version: sql`${item_actions.version} + 1`,
        })
        .where(
          and(
            eq(item_actions.action_id, existingAction.action_id),
            eq(item_actions.update_count, existingAction.update_count),
            ...(body.version === undefined ? [] : [eq(item_actions.version, body.version)]),
          ),
        )
        .returning({
          action_id: item_actions.action_id,
          action_type: item_actions.action_type,
          action_status: item_actions.action_status,
          update_count: item_actions.update_count,
          version: item_actions.version,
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

      if (ctx.requiresReceiverConsent && body.consent?.acknowledged) {
        await recordAcceptConsent(tx, row, body, ctx.partyUserId, ctx.options.consentContext);
      }

      // Guardian accept-consent, only after a verified guardian OTP for
      // this accept.
      if (ctx.guardianVerified) {
        await recordGuardianAcceptConsent(tx, row, body, ctx.partyUserId, ctx.options.consentContext);
      }

      await ctx.options.inTransaction?.(tx, changedOf(row));

      return { kind: 'ok' as const, updatedAction: row };
    })
    .catch((err: unknown) => {
      if (err instanceof ConsentWriteError) return { kind: 'consentFailed' as const, err };
      throw err;
    });

  if (txOutcome.kind === 'conflict') {
    throw new BulkItemFailure(
      'ACTION_CONFLICT',
      'This request was updated by someone else; reload and try again.',
    );
  }
  if (txOutcome.kind === 'consentFailed') {
    ctx.options.log.error(
      { err: txOutcome.err, action_id: existingAction.action_id },
      'accept consent write failed; status change rolled back (fail-closed)',
    );
    throw new BulkItemFailure(
      'CONSENT_WRITE_FAILED',
      'Failed to record consent; the status change was not applied.',
    );
  }
  return txOutcome.updatedAction;
}

/** The receiver's accept-consent row; a failure rolls the status back. */
async function recordAcceptConsent(
  tx: DbOrTx,
  row: UpdatedAction,
  body: StatusBody,
  partyUserId: string,
  consentContext: LedgerContext | undefined,
): Promise<void> {
  // Version derived server-side from the loaded consent config, never
  // trusted from the client.
  const acceptVersion = await resolveConsentVersion({
    network: row.target_item_network,
    brand: body.consent?.brand,
    category: 'action',
    actionType: row.action_type,
    stage: 'accept',
  });
  if (acceptVersion === null) {
    throw new ConsentWriteError(
      `accept consent version not configured for ${row.action_type}`,
    );
  }
  try {
    await recordConsent(
      tx,
      [
        actionConsentRow({
          actionType: row.action_type,
          actionStage: 'accept',
          userId: partyUserId,
          itemId: row.target_item_id,
          actionId: body.action_id,
          network: row.target_item_network,
          brand: body.consent?.brand ?? null,
          documentVersion: acceptVersion,
          source: 'action',
        }),
      ],
      consentContext,
    );
  } catch (err) {
    throw new ConsentWriteError('consent write failed', { cause: err });
  }
}

/**
 * Guardian accept-consent. Same shape and fail-closed behaviour as the adult
 * row, with `source:'guardian'` and the u18 metadata tag. Action statements
 * have no u18 variant, so the version comes from the same resolver.
 */
async function recordGuardianAcceptConsent(
  tx: DbOrTx,
  row: UpdatedAction,
  body: StatusBody,
  partyUserId: string,
  consentContext: LedgerContext | undefined,
): Promise<void> {
  const guardianVersion = await resolveConsentVersion({
    network: row.target_item_network,
    category: 'action',
    actionType: row.action_type,
    stage: 'accept',
  });
  if (guardianVersion === null) {
    throw new ConsentWriteError(
      `guardian accept consent version not configured for ${row.action_type}`,
    );
  }
  try {
    await recordConsent(
      tx,
      [
        guardianActionConsentRow({
          actionType: row.action_type,
          actionStage: 'accept',
          userId: partyUserId,
          itemId: row.target_item_id,
          actionId: body.action_id,
          network: row.target_item_network,
          brand: body.consent?.brand ?? null,
          documentVersion: guardianVersion,
        }),
      ],
      consentContext,
    );
  } catch (err) {
    throw new ConsentWriteError('guardian consent write failed', { cause: err });
  }
}

/**
 * After commit: stores and mirrors the action event and, for a receiver
 * response, sends the status notifications.
 */
async function emitStatusChanged(
  updatedAction: UpdatedAction,
  body: StatusBody,
  eventPayload: EventPayload,
  isCancellation: boolean,
  log: FastifyBaseLogger,
): Promise<void> {
  const targetRef = {
    item_network: updatedAction.target_item_network,
    item_domain: updatedAction.target_item_domain,
    item_type: updatedAction.target_item_type,
    item_id: updatedAction.target_item_id,
    item_instance_url: updatedAction.target_item_instance_url,
  };
  const sourceRef = {
    item_network: updatedAction.source_item_network,
    item_domain: updatedAction.source_item_domain,
    item_type: updatedAction.source_item_type,
    item_id: updatedAction.source_item_id,
    item_instance_url: updatedAction.source_item_instance_url,
  };
  const targetItemSnapshot = await fetchLocalItemSnapshot(db, targetRef);
  const sourceItemSnapshot =
    updatedAction.source_item_instance_url === getCurrentApiBaseUrl()
      ? await fetchLocalItemSnapshot(db, sourceRef)
      : null;

  const storedEvent = {
    origin_instance_domain: getCurrentApiBaseUrl(),
    action_type: updatedAction.action_type,
    action_id: updatedAction.action_id,
    action_status: updatedAction.action_status,
    update_count: updatedAction.update_count,
    source_item: sourceRef,
    target_item: targetRef,
    source_item_owner: updatedAction.source_item_owner ?? sourceItemSnapshot?.created_by ?? null,
    target_item_owner: updatedAction.target_item_owner ?? targetItemSnapshot?.created_by ?? null,
    source_item_locations: sourceItemSnapshot?.item_locations ?? [],
    target_item_locations: targetItemSnapshot?.item_locations ?? [],
    event_payload: eventPayload,
    remarks: body.remarks,
  };

  // Accept-consent is recorded inside the status-update transaction
  // (fail-closed), so the event below is emitted only after it committed.
  const createdEvent = await insertActionEvent(db, storedEvent);

  // No email for a cancellation: it must not reuse the receiver-response
  // copy, and no cancellation copy exists yet.
  if (!createdEvent || isCancellation) return;
  void dispatchActionNotifications(
    {
      lifecycle: 'status',
      actionType: updatedAction.action_type,
      actionId: updatedAction.action_id,
      status: updatedAction.action_status,
      updateCount: updatedAction.update_count,
      currentInstanceUrl: getCurrentApiBaseUrl(),
      source: {
        ownerUserId: storedEvent.source_item_owner,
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
    log,
  ).catch((err) =>
    log.error({ err }, 'action notification dispatch failed'),
  );
}

const changedOf = (row: ChangedActionStatus): ChangedActionStatus => ({
  action_id: row.action_id,
  action_type: row.action_type,
  action_status: row.action_status,
  update_count: row.update_count,
  version: row.version,
});

async function assertExternalSideAllowed(
  action: ActionRow,
  partySide: PartySide,
  log: StatusChangeOptions['log'],
): Promise<void> {
  const blocked = await externalSideBlocked(action, partySide, log);
  if (blocked) throw blocked;
}

async function externalSideBlocked(
  action: ActionRow,
  partySide: PartySide,
  log: StatusChangeOptions['log'],
): Promise<BulkItemFailure | null> {
  const sides = [
    { side: 'source' as const, owner: action.source_item_owner, domain: action.source_item_domain, network: action.source_item_network, item: action.source_item_id, other: action.target_item_id },
    { side: 'target' as const, owner: action.target_item_owner, domain: action.target_item_domain, network: action.target_item_network, item: action.target_item_id, other: action.source_item_id },
  ];
  for (const s of sides) {
    if (s.owner === null || s.side !== partySide) continue;
    const gate = await guardianActionGate({
      ownerUserId: s.owner,
      network: s.network,
      sourceDomain: s.domain,
      actionType: action.action_type,
      sourceItemId: s.item,
      targetItemId: s.other,
      channel: 'external',
      log,
    });
    if (gate.status !== 'external_minor_blocked') continue;
    return guardianGateFailure(gate);
  }
  return null;
}
