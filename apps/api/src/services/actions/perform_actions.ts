import z, {
  getActionInteraction,
  mergeItemStateWithPrivate,
  projectPrivateStateForSchema,
  validateAgainstJsonSchema,
  JsonSchemaValidationError,
  type CreateActionBody,
} from '@dpg/schemas';
import type { FastifyBaseLogger } from 'fastify';
import { apiConfig, getCurrentApiBaseUrl } from '@/config';
import {
  buildNetworkActionTargetItem,
  fetchLocalItemSnapshot,
  normalizeInstanceUrl,
} from '@/utils/action_event_runtime';
import { db } from '@api/db/postgres/drizzle_config';
import { getNetworkConfigById } from '@/network_configs';
import { isServedDomainBinding } from '@/utils/served_domain_guard';
import { runBulk, BulkItemFailure, type BulkOutcome } from '@/utils/bulk_runner';
import {
  guardianActionGate,
  guardianBulkActionGate,
  guardianGateFailure,
  type BulkGateItem,
  type GateResult,
} from '@/services/guardian_action_gate';
import { guardianActionConsentRow } from '@/services/guardian_consent_rows';
import { recordConsent } from '@/services/consent/ledger';
import { accountConsentWithdrawn, CONSENT_WITHDRAWN } from '@/services/consent/account_consent_gate';
import { resolveConsentVersion } from '@/services/consent_version';
import { buildPeerHeaders } from '@/utils/instance_token';

export type PerformAudit = {
  performed_by_org_id: string | null;
  performed_by_coordinator_id: string | null;
  performed_by_service_user_id: string | null;
};

/** Whose profile the action is from, and who performs it. */
export type PerformActor =
  | { ok: true; effective_user_id: string; audit: PerformAudit }
  | { ok: false; failure: BulkItemFailure };

export type PerformedAction = {
  action_id: string;
  action_type: string;
  action_status: string;
  update_count: number;
  source_item_id: string;
  target_item_id: string;
};

export type PerformOptions<B extends CreateActionBody> = {
  bodySchema: z.ZodType<B>;
  /** Decides the actor for one parsed entry; a failure is that entry's error. */
  resolveActor: (body: B) => Promise<PerformActor>;
  /** `external` for an org acting for the person: U18 actions are blocked there. */
  channel: 'self' | 'external';
  log: FastifyBaseLogger;
  /** `request.guardian_approved`: the guardian already approved this request. */
  guardianApproved?: boolean;
  /** `requestActor(request)`: recorded as the action's `created_by`. */
  actor: string;
  /** The voice bot the actor used. */
  voiceClientId?: string;
};

// Pre-pass for a batch: gate the U18-gated subset with one guardian OTP + one
// email, returning a GateResult per item index. Items that fail to parse or
// resolve are not batched; the per-item handler gates them and reports their
// errors. The OTP is read from the first item carrying `guardian_otp`.
async function buildBulkGuardianGate<B extends CreateActionBody>(
  items: unknown[],
  options: PerformOptions<B>,
): Promise<Map<number, GateResult>> {
  const gateItems: BulkGateItem[] = [];
  let otp: string | undefined;
  for (let index = 0; index < items.length; index++) {
    const parsed = options.bodySchema.safeParse(items[index]);
    if (!parsed.success) continue;
    const body = parsed.data;
    if (!otp && body.guardian_otp) otp = body.guardian_otp;
    const actor = await options.resolveActor(body);
    if (!actor.ok) continue;
    gateItems.push({
      index,
      ownerUserId: actor.effective_user_id,
      network: body.source_item.item_network,
      sourceDomain: body.source_item.item_domain,
      actionType: body.action_type,
      sourceItemId: body.source_item.item_id,
      targetItemId: body.target_item.item_id,
    });
  }
  if (gateItems.length === 0) return new Map();
  return guardianBulkActionGate({ items: gateItems, otp, log: options.log, guardianApproved: options.guardianApproved });
}

/**
 * Creates each action in `items` through the target instance's
 * `/network/action/perform`, best-effort per item, and returns the per-item
 * results. Shared by the `/action/perform` alias and `POST /actions`; only
 * how the actor is decided differs between them.
 */
export async function performActions<B extends CreateActionBody>(
  items: unknown[],
  options: PerformOptions<B>,
): Promise<BulkOutcome<PerformedAction>> {
  const { log } = options;
  const sourceInstanceUrl = getCurrentApiBaseUrl();

  // Only a genuine batch (>1 item) within the bulk limit uses the one-OTP-per-
  // batch gate; an over-limit batch is left for runBulk to reject with
  // BULK_LIMIT_EXCEEDED. If the pre-pass errors, the per-item gate (still
  // fail-closed) takes over.
  //
  // Skipped on an external / on-behalf channel: the batch gate has no channel
  // awareness and would offer a minor the guardian-OTP path that is withheld
  // off the app. The per-action gate returns `external_minor_blocked`
  // (MINOR_ACTION_CHANNEL_BLOCKED) instead.
  let batchGate: Map<number, GateResult> | undefined;
  if (items.length > 1 && items.length <= apiConfig.bulk_max_items && options.channel === 'self') {
    try {
      batchGate = await buildBulkGuardianGate(items, options);
    } catch (err) {
      log.error({ err }, 'bulk guardian pre-pass failed; falling back to per-action gate');
      batchGate = undefined;
    }
  }

  return runBulk(
    items,
    async (raw, index): Promise<PerformedAction> => {
      const parsed = options.bodySchema.safeParse(raw);
      if (!parsed.success) {
        throw new BulkItemFailure(
          'INVALID_PAYLOAD',
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        );
      }
      const body = parsed.data;

      const actor = await options.resolveActor(body);
      if (!actor.ok) throw actor.failure;

      if (!isServedDomainBinding(body.source_item.item_network, body.source_item.item_domain)) {
        throw new BulkItemFailure(
          'UNSERVED_DOMAIN_BINDING',
          `This API instance does not serve "${body.source_item.item_network}/${body.source_item.item_domain}".`,
        );
      }

      const sourceItem = { ...body.source_item, item_instance_url: sourceInstanceUrl };
      const targetItem = buildNetworkActionTargetItem(body.target_item);

      const sourceItemSnapshot = await liveOwnedSource(sourceItem, actor.effective_user_id, body.source_item.item_network);

      // U18 guardian gate: `not_required` for adults and ungated domains. For
      // a gated minor it issues/verifies a guardian OTP scoped to this action;
      // the guardian consent row is written only after the action write
      // succeeds. In a bulk submit the pre-pass already produced this item's
      // result. `channel` blocks U18 actions initiated on an external
      // (aggregator) channel.
      const guardianGate =
        batchGate?.get(index) ??
        (await guardianActionGate({
          ownerUserId: actor.effective_user_id,
          network: body.source_item.item_network,
          sourceDomain: body.source_item.item_domain,
          actionType: body.action_type,
          sourceItemId: body.source_item.item_id,
          targetItemId: body.target_item.item_id,
          channel: options.channel,
          otp: body.guardian_otp,
          log,
          guardianApproved: options.guardianApproved,
        }));
      const guardianGateFail = guardianGateFailure(guardianGate);
      if (guardianGateFail) throw guardianGateFail;

      let requirementsSnapshot: CreateActionBody['requirements_snapshot'];
      try {
        requirementsSnapshot = await checkedRequirements(body, sourceItem, targetItem, sourceItemSnapshot, log);
      } catch (err) {
        if (err instanceof BulkItemFailure) throw err;
        log.error(
          {
            err,
            index,
            action_type: body.action_type,
            target_item_id: body.target_item.item_id,
            target_instance_url: body.target_item.item_instance_url,
          },
          'Failed to validate action request',
        );
        throw new BulkItemFailure(
          'INVALID_ACTION_REQUEST',
          err instanceof Error ? err.message : 'Invalid action request',
          err instanceof JsonSchemaValidationError ? err.fields : undefined,
        );
      }

      const result = await sendToTarget(
        {
          action_type: body.action_type,
          source_item: sourceItem,
          target_item: targetItem,
          source_item_owner: actor.effective_user_id,
          requirements_snapshot: requirementsSnapshot,
          performed_by_org_id: actor.audit.performed_by_org_id,
          performed_by_coordinator_id: actor.audit.performed_by_coordinator_id,
          performed_by_service_user_id: actor.audit.performed_by_service_user_id,
          created_by: options.actor,
          voice_client_id: options.voiceClientId,
          consent: body.consent,
        },
        index,
        log,
      );

      // Guardian action consent, only after a verified guardian OTP for this
      // action.
      if (guardianGate.status === 'verified') {
        await recordGuardianInitiateConsent(body, actor.effective_user_id, result.action_id, log);
      }

      return result;
    },
    {
      okStatus: 201,
      maxItems: apiConfig.bulk_max_items,
      onUnexpectedError: (err, index) =>
        log.error({ err, index }, 'bulk perform action unexpected error'),
    },
  );
}

type ActionItemRef = ReturnType<typeof buildNetworkActionTargetItem>;
type SourceSnapshot = NonNullable<Awaited<ReturnType<typeof fetchLocalItemSnapshot>>>;

/** The source item's snapshot, refused unless it exists, is the actor's and is live. */
async function liveOwnedSource(
  sourceItem: ActionItemRef,
  effectiveUserId: string,
  network: string,
): Promise<SourceSnapshot> {
  const sourceItemSnapshot = await fetchLocalItemSnapshot(db, sourceItem);
  if (!sourceItemSnapshot) {
    throw new BulkItemFailure('SOURCE_ITEM_NOT_FOUND', 'Source item does not exist on this instance');
  }
  if (sourceItemSnapshot.created_by !== effectiveUserId) {
    throw new BulkItemFailure(
      'SOURCE_ITEM_NOT_OWNED_BY_ACTOR',
      'source_item must be owned by the effective actor (request.user or acting_as_user_id)',
    );
  }

  // Withdrawn terms or privacy stop new actions until given again (#1061 §2g).
  if (await accountConsentWithdrawn(effectiveUserId, network)) {
    throw new BulkItemFailure('CONSENT_REQUIRED', CONSENT_WITHDRAWN.message);
  }

  // Aggregate response code is set by runBulk (207/422); the per-entry error carries the machine-readable code.
  if (sourceItemSnapshot.lifecycle_status !== 'live') {
    throw new BulkItemFailure('PROFILE_NOT_LIVE', 'source_item is not live; cannot perform actions');
  }
  return sourceItemSnapshot;
}

/** Refuses a target whose domain or instance the network does not list. */
function assertTargetListed(
  networkConfig: Awaited<ReturnType<typeof getNetworkConfigById>>,
  targetItem: ActionItemRef,
): void {
  const domainListed = networkConfig.domains.some((domain) => domain.id === targetItem.item_domain);
  if (!domainListed) {
    throw new BulkItemFailure(
      'INVALID_TARGET_ITEM',
      `Domain "${targetItem.item_domain}" is not defined for network "${targetItem.item_network}".`,
    );
  }

  const allowedInstance = networkConfig.instances.some(
    (instance) =>
      instance.domain_id === targetItem.item_domain &&
      normalizeInstanceUrl(instance.instance_url) ===
        normalizeInstanceUrl(targetItem.item_instance_url),
  );

  if (!allowedInstance) {
    throw new BulkItemFailure(
      'INVALID_TARGET_INSTANCE',
      'Target item instance URL is not allowed for this network/domain',
    );
  }
}

/**
 * Checks the target and the initiator's consent against the network's
 * interaction rule, and returns the requirements snapshot (with the source's
 * private values the rule asks for) validated against its schema.
 */
async function checkedRequirements(
  body: CreateActionBody,
  sourceItem: ActionItemRef,
  targetItem: ActionItemRef,
  sourceItemSnapshot: SourceSnapshot,
  log: FastifyBaseLogger,
): Promise<CreateActionBody['requirements_snapshot']> {
  const networkConfig = await getNetworkConfigById(targetItem.item_network);
  assertTargetListed(networkConfig, targetItem);

  const interaction = getActionInteraction(networkConfig, {
    actionType: body.action_type,
    fromNetwork: sourceItem.item_network,
    fromDomain: sourceItem.item_domain,
    fromItemType: sourceItem.item_type,
    toNetwork: targetItem.item_network,
    toDomain: targetItem.item_domain,
    toItemType: targetItem.item_type,
  });

  if (interaction.reveals_pii_on_status.length > 0) {
    if (!body.consent?.acknowledged) {
      throw new BulkItemFailure('CONSENT_REQUIRED', 'Initiator consent acknowledgment required for this action.');
    }
    log.info(
      {
        side: 'initiator',
        action_type: body.action_type,
        target_item_id: body.target_item.item_id,
        consent_version: body.consent.version,
      },
      'consent recorded',
    );
  }

  const requirementsSnapshot = mergeItemStateWithPrivate(
    body.requirements_snapshot,
    projectPrivateStateForSchema(
      interaction.requirement_schema,
      sourceItemSnapshot.private_state,
    ),
  );

  validateAgainstJsonSchema(
    interaction.requirement_schema,
    requirementsSnapshot,
    'action requirements',
    { allowAdditionalProperties: apiConfig.allow_extra_schema_data },
  );
  return requirementsSnapshot;
}

/**
 * Sends the action to the target instance's `/network/action/perform` and
 * returns the created action, or that entry's error.
 */
async function sendToTarget(
  payload: Record<string, unknown> & { action_type: string; target_item: ActionItemRef },
  index: number,
  log: FastifyBaseLogger,
): Promise<PerformedAction> {
  const targetItem = payload.target_item;
  let responseOk: boolean;
  let responseBody: Record<string, unknown>;
  try {
    // This body asserts identity (`source_item_owner`, `performed_by_*`),
    // so it is signed (AUTH-VULN-05) and the receiver's strict peer guard
    // rejects an unsigned or tampered request. The signature covers path +
    // these exact bytes: build the body once, hash and send it, never
    // re-stringify.
    const target = new URL(
      '/api/v1/network/action/perform',
      targetItem.item_instance_url
    );
    const requestBody = JSON.stringify(payload);
    const response = await fetch(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...buildPeerHeaders(target.pathname, requestBody),
      },
      body: requestBody,
    });
    responseOk = response.ok;
    responseBody = (await response.json()) as Record<string, unknown>;
  } catch (err) {
    log.error(
      {
        err,
        index,
        action_type: payload.action_type,
        target_instance_url: targetItem.item_instance_url,
      },
      'Failed to call target instance perform action API',
    );
    throw new BulkItemFailure(
      'TARGET_INSTANCE_UNAVAILABLE',
      'Failed to reach the target instance perform action API',
    );
  }

  if (!responseOk) {
    const code = typeof responseBody.error === 'string' ? responseBody.error : 'TARGET_INSTANCE_ERROR';
    const message =
      typeof responseBody.message === 'string'
        ? responseBody.message
        : 'Target instance rejected the action';
    throw new BulkItemFailure(code, message);
  }

  return responseBody as PerformedAction;
}

/**
 * Writes the guardian initiate-consent row. Same shape as the adult
 * initiate-consent row (see network/action/perform_action.ts), with
 * `source:'guardian'` and the u18 metadata tag. Action statements have no u18
 * variant, so the version comes from the same resolver.
 */
async function recordGuardianInitiateConsent(
  body: CreateActionBody,
  wardUserId: string,
  actionId: string,
  log: FastifyBaseLogger,
): Promise<void> {
  const guardianVersion = await resolveConsentVersion({
    network: body.source_item.item_network,
    category: 'action',
    actionType: body.action_type,
    stage: 'initiate',
  });
  if (guardianVersion === null) {
    // Fail-closed: the action already reached the target instance, but
    // with no consent version the guardian row cannot be recorded, so
    // this item is reported as failed rather than as a success.
    throw new BulkItemFailure(
      'CONSENT_VERSION_UNCONFIGURED',
      'u18 action consent version not configured',
    );
  }
  try {
    // Minors act in-app only, so the guardian signed in is the actor.
    await recordConsent(
      db,
      [
        guardianActionConsentRow({
          actionType: body.action_type,
          actionStage: 'initiate',
          userId: wardUserId,
          itemId: body.source_item.item_id,
          actionId,
          network: body.source_item.item_network,
          brand: body.consent?.brand ?? null,
          documentVersion: guardianVersion,
        }),
      ],
      { actor: `account:${wardUserId}`, channel: 'self' },
    );
  } catch (err) {
    // The action already committed at the target instance; throwing would
    // invite a double-submitting retry. Logged for reconciliation instead.
    log.error(
      { err, action_id: actionId, ward_user_id: wardUserId },
      'guardian action consent row write FAILED after the action committed — reconcile',
    );
  }
}
