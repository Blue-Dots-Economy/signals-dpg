import z, {
  getActionInteraction,
  mergeItemStateWithPrivate,
  PerformActionBodySchema,
  projectPrivateStateForSchema,
  validateAgainstJsonSchema,
  JsonSchemaValidationError,
  BulkPerformActionResponseSchema,
  BulkRequestErrorSchema,
} from '@dpg/schemas';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { apiConfig, getCurrentApiBaseUrl, signalsSearchConfig } from '@/config';
import {
  buildNetworkActionTargetItem,
  fetchLocalItemSnapshot,
  normalizeInstanceUrl,
} from '@/utils/action_event_runtime';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import { getNetworkConfigById } from '@/network_configs';
import { isServedDomainBinding } from '@/utils/served_domain_guard';
import {
  resolve_acting_actor,
  action_error_messages,
  lookup_user_for_acting,
} from './_resolve_acting_actor.js';
import { runBulk, BulkItemFailure } from '@/utils/bulk_runner';
import {
  guardianActionGate,
  guardianBulkActionGate,
  guardianGateFailure,
  type BulkGateItem,
  type GateResult,
} from '@/services/guardian_action_gate';
import { guardianActionConsentRow } from '@/services/guardian_consent_rows';
import { resolveConsentVersion } from '@/services/consent_version';
import { buildPeerHeaders } from '@/utils/instance_token';
import { isExchangeAdapterCaller } from '@/utils/exchange_adapter_caller';
import {
  createCopyAction,
  exchangeGateFor,
  findExchangeCopyTarget,
} from '@/services/actions/exchange_copy';

const BulkPerformActionBodySchema = z.array(z.unknown());

export const perform_action: FastifyPluginAsyncZod = async function (fastify) {
  // Single-object body: voice tools (Raya/Litwiz) can only send a JSON object.
  fastify.route({
    url: '/perform',
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['action'],
      body: PerformActionBodySchema,
      response: {
        201: BulkPerformActionResponseSchema,
        422: BulkPerformActionResponseSchema,
      },
    },
    handler: (request, reply) =>
      runPerformActions([request.body], request, reply),
  });

  // Array body: a genuine batch.
  fastify.route({
    url: '/perform/bulk',
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['action'],
      body: BulkPerformActionBodySchema,
      response: {
        201: BulkPerformActionResponseSchema,
        207: BulkPerformActionResponseSchema,
        422: BulkPerformActionResponseSchema,
        400: BulkRequestErrorSchema,
      },
    },
    handler: (request, reply) =>
      runPerformActions(request.body as unknown[], request, reply),
  });
};

// Pre-pass for the bulk route: gate the U18-gated subset with one guardian OTP
// + one email, returning a GateResult per item index. Items that fail to parse
// or resolve are not batched; the per-item handler gates them and reports
// their errors. The OTP is read from the first item carrying `guardian_otp`.
async function buildBulkGuardianGate(
  items: unknown[],
  request: FastifyRequest,
): Promise<Map<number, GateResult>> {
  const gateItems: BulkGateItem[] = [];
  let otp: string | undefined;
  for (let index = 0; index < items.length; index++) {
    const parsed = PerformActionBodySchema.safeParse(items[index]);
    if (!parsed.success) continue;
    const body = parsed.data;
    if (!otp && body.guardian_otp) otp = body.guardian_otp;
    const actor = await resolve_acting_actor({
      acting_org: request.acting_org,
      request_user_id: request.user?.id,
      acting_as_user_id: body.acting_as_user_id,
      lookup_user: lookup_user_for_acting,
    });
    if (!actor.ok) continue;
    gateItems.push({
      index,
      wardUserId: actor.effective_user_id,
      network: body.source_item.item_network,
      sourceDomain: body.source_item.item_domain,
      actionType: body.action_type,
      sourceItemId: body.source_item.item_id,
      targetItemId: body.target_item.item_id,
    });
  }
  if (gateItems.length === 0) return new Map();
  return guardianBulkActionGate({ items: gateItems, otp, log: request.log });
}

async function runPerformActions(
  items: unknown[],
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const sourceInstanceUrl = getCurrentApiBaseUrl();

  // Only a genuine batch (>1 item) within the bulk limit uses the one-OTP-per-
  // batch gate; an over-limit batch is left for runBulk to reject with
  // BULK_LIMIT_EXCEEDED. If the pre-pass errors, the per-item gate (still
  // fail-closed) takes over.
  //
  // Skipped on an external / on-behalf channel (`request.acting_org`): the
  // batch gate has no channel awareness and would offer a minor the guardian-OTP
  // path that is withheld off the app. The per-action gate returns
  // `external_minor_blocked` (MINOR_ACTION_CHANNEL_BLOCKED) instead.
  let batchGate: Map<number, GateResult> | undefined;
  if (items.length > 1 && items.length <= apiConfig.bulk_max_items && !request.acting_org) {
    try {
      batchGate = await buildBulkGuardianGate(items, request);
    } catch (err) {
      request.log.error({ err }, 'bulk guardian pre-pass failed; falling back to per-action gate');
      batchGate = undefined;
    }
  }

  const outcome = await runBulk(
    items,
    async (raw, index) => {
      const parsed = PerformActionBodySchema.safeParse(raw);
      if (!parsed.success) {
        throw new BulkItemFailure(
          'INVALID_PAYLOAD',
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        );
      }
      const body = parsed.data;

      const actor = await resolve_acting_actor({
        acting_org: request.acting_org,
        request_user_id: request.user.id,
        acting_as_user_id: body.acting_as_user_id,
        lookup_user: lookup_user_for_acting,
      });
      if (!actor.ok) {
        throw new BulkItemFailure(actor.error, action_error_messages[actor.error]);
      }

      if (!isServedDomainBinding(body.source_item.item_network, body.source_item.item_domain)) {
        throw new BulkItemFailure(
          'UNSERVED_DOMAIN_BINDING',
          `This API instance does not serve "${body.source_item.item_network}/${body.source_item.item_domain}".`,
        );
      }

      const sourceItem = { ...body.source_item, item_instance_url: sourceInstanceUrl };
      const targetItem = buildNetworkActionTargetItem(body.target_item);

      const sourceItemSnapshot = await fetchLocalItemSnapshot(db, sourceItem);
      if (!sourceItemSnapshot) {
        throw new BulkItemFailure('SOURCE_ITEM_NOT_FOUND', 'Source item does not exist on this instance');
      }
      if (sourceItemSnapshot.created_by !== actor.effective_user_id) {
        throw new BulkItemFailure(
          'SOURCE_ITEM_NOT_OWNED_BY_ACTOR',
          'source_item must be owned by the effective actor (request.user or acting_as_user_id)',
        );
      }

      // Aggregate response code is set by runBulk (207/422); the per-entry error carries the machine-readable code.
      if (sourceItemSnapshot.lifecycle_status !== 'live') {
        throw new BulkItemFailure('PROFILE_NOT_LIVE', 'source_item is not live; cannot perform actions');
      }

      // A copy of another exchange's record: checked here, sent by the Exchange
      // Adapter (R21-1). Only the Adapter may ask, so the prepared request,
      // which carries the user's private fields, only ever goes back to it.
      // Refused before the guardian gate, so no OTP is sent for a request that
      // cannot go through.
      const copyTarget = await findExchangeCopyTarget(body.target_item);
      if (copyTarget && !(await isExchangeAdapterCaller(request))) {
        throw new BulkItemFailure(
          'EXCHANGE_ROUTE_REQUIRED',
          'Actions on another exchange\'s record must go through the Exchange Adapter.',
        );
      }
      if (copyTarget && !signalsSearchConfig.exchange_actions_enabled) {
        throw new BulkItemFailure(
          'EXCHANGE_ACTIONS_DISABLED',
          'Actions on other exchanges\' records are not enabled on this exchange.',
        );
      }
      const copyConsent = copyTarget ? await exchangeInitiateConsent(body) : null;

      // U18 guardian gate: `not_required` for adults and ungated domains. For
      // a gated minor it issues/verifies a guardian OTP scoped to this action;
      // the guardian consent row is written only after the action write
      // succeeds. In a bulk submit the pre-pass already produced this item's
      // result. `channel` blocks U18 actions initiated on an external
      // (aggregator) channel.
      const guardianGate =
        batchGate?.get(index) ??
        (await guardianActionGate({
          wardUserId: actor.effective_user_id,
          network: body.source_item.item_network,
          sourceDomain: body.source_item.item_domain,
          actionType: body.action_type,
          sourceItemId: body.source_item.item_id,
          targetItemId: body.target_item.item_id,
          channel: request.acting_org ? 'external' : 'self',
          otp: body.guardian_otp,
          log: request.log,
        }));
      const guardianGateFail = guardianGateFailure(guardianGate);
      if (guardianGateFail) throw guardianGateFail;

      if (copyTarget && copyConsent) {
        const copySnapshotRef = { ...targetItem, item_instance_url: copyTarget.instanceUrl };
        let exchangeConfig: Awaited<ReturnType<typeof getNetworkConfigById>>;
        let copyRequirements: Record<string, unknown>;
        try {
          exchangeConfig = await getNetworkConfigById(copyTarget.exchangeNetwork);
          copyRequirements = checkInteraction({
            body,
            index,
            request,
            networkConfig: exchangeConfig,
            sourceItem,
            // Interactions are declared on the exchange network: the copy's
            // own item_network is the holding exchange's id.
            target: { ...copySnapshotRef, item_network: copyTarget.exchangeNetwork },
            privateState: sourceItemSnapshot.private_state,
            checkTargetInstance: false,
          });
        } catch (err) {
          throw toInvalidActionRequest(err, request, body, index);
        }
        const copyResult = await createCopyAction({
          actionType: body.action_type,
          source: sourceItem,
          target: copySnapshotRef,
          copy: copyTarget,
          exchangeConfig,
          ownerUserId: actor.effective_user_id,
          requirementsSnapshot: copyRequirements,
          performedByOrgId: actor.audit.performed_by_org_id,
          performedByServiceUserId: actor.audit.performed_by_service_user_id,
          consent: copyConsent.consent,
          consentVersion: copyConsent.version,
          gate: await exchangeGateFor(
            actor.effective_user_id,
            request.acting_org ? 'external' : 'self',
            guardianGate.status === 'verified',
          ),
        });
        await recordGuardianInitiateConsent(
          request,
          body,
          actor.effective_user_id,
          guardianGate,
          copyResult.action_id,
          'exchange_initiate',
          copyTarget.peer,
        );
        return copyResult;
      }

      let requirementsSnapshot: Record<string, unknown>;
      try {
        const networkConfig = await getNetworkConfigById(targetItem.item_network);
        requirementsSnapshot = checkInteraction({
          body,
          index,
          request,
          networkConfig,
          sourceItem,
          target: targetItem,
          privateState: sourceItemSnapshot.private_state,
          checkTargetInstance: true,
        });
      } catch (err) {
        throw toInvalidActionRequest(err, request, body, index);
      }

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
        const requestBody = JSON.stringify({
          action_type: body.action_type,
          source_item: sourceItem,
          target_item: targetItem,
          source_item_owner: actor.effective_user_id,
          requirements_snapshot: requirementsSnapshot,
          performed_by_org_id: actor.audit.performed_by_org_id,
          performed_by_service_user_id: actor.audit.performed_by_service_user_id,
          consent: body.consent,
        });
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
        request.log.error(
          {
            err,
            index,
            action_type: body.action_type,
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

      const result = responseBody as {
        action_id: string;
        action_type: string;
        action_status: string;
        update_count: number;
        source_item_id: string;
        target_item_id: string;
      };

      await recordGuardianInitiateConsent(request, body, actor.effective_user_id, guardianGate, result.action_id);

      return result;
    },
    {
      okStatus: 201,
      maxItems: apiConfig.bulk_max_items,
      onUnexpectedError: (err, index) =>
        request.log.error({ err, index }, 'bulk perform action unexpected error'),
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
}

type PerformBody = z.infer<typeof PerformActionBodySchema>;
type ActionItemRef = PerformBody['target_item'];

/**
 * Domain, target instance, interaction, initiate consent and requirements
 * checks; returns the requirements with the source's private fields merged in.
 * `checkTargetInstance` is false for a copy, whose instance is another
 * exchange's and is not in this network's instance list.
 */
function checkInteraction(args: {
  body: PerformBody;
  index: number;
  request: FastifyRequest;
  networkConfig: Awaited<ReturnType<typeof getNetworkConfigById>>;
  sourceItem: ActionItemRef;
  target: ActionItemRef;
  privateState: Record<string, unknown>;
  checkTargetInstance: boolean;
}): Record<string, unknown> {
  const { body, networkConfig, sourceItem, target } = args;
  const matchedDomain = networkConfig.domains.find((domain) => domain.id === target.item_domain);
  if (!matchedDomain) {
    throw new BulkItemFailure(
      'INVALID_TARGET_ITEM',
      `Domain "${target.item_domain}" is not defined for network "${target.item_network}".`,
    );
  }

  if (args.checkTargetInstance) {
    const allowedInstance = networkConfig.instances.some(
      (instance) =>
        instance.domain_id === target.item_domain &&
        normalizeInstanceUrl(instance.instance_url) === normalizeInstanceUrl(target.item_instance_url),
    );
    if (!allowedInstance) {
      throw new BulkItemFailure(
        'INVALID_TARGET_INSTANCE',
        'Target item instance URL is not allowed for this network/domain',
      );
    }
  }

  const interaction = getActionInteraction(networkConfig, {
    actionType: body.action_type,
    fromNetwork: sourceItem.item_network,
    fromDomain: sourceItem.item_domain,
    fromItemType: sourceItem.item_type,
    toNetwork: target.item_network,
    toDomain: target.item_domain,
    toItemType: target.item_type,
  });

  if (interaction.reveals_pii_on_status.length > 0 && !body.consent?.acknowledged) {
    throw new BulkItemFailure('CONSENT_REQUIRED', 'Initiator consent acknowledgment required for this action.');
  }

  if (interaction.reveals_pii_on_status.length > 0 && body.consent?.acknowledged) {
    args.request.log.info(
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
    projectPrivateStateForSchema(interaction.requirement_schema, args.privateState),
  );

  validateAgainstJsonSchema(interaction.requirement_schema, requirementsSnapshot, 'action requirements', {
    allowAdditionalProperties: apiConfig.allow_extra_schema_data,
  });
  return requirementsSnapshot;
}

function toInvalidActionRequest(
  err: unknown,
  request: FastifyRequest,
  body: PerformBody,
  index: number,
): BulkItemFailure {
  if (err instanceof BulkItemFailure) return err;
  request.log.error(
    {
      err,
      index,
      action_type: body.action_type,
      target_item_id: body.target_item.item_id,
      target_instance_url: body.target_item.item_instance_url,
    },
    'Failed to validate action request',
  );
  return new BulkItemFailure(
    'INVALID_ACTION_REQUEST',
    err instanceof Error ? err.message : 'Invalid action request',
    err instanceof JsonSchemaValidationError ? err.fields : undefined,
  );
}

/**
 * The acknowledgment of the `exchange_initiate` statement a copy needs (R24-5)
 * and the version in force. Both are checked before anything is created or sent.
 */
async function exchangeInitiateConsent(
  body: PerformBody,
): Promise<{ consent: NonNullable<PerformBody['consent']>; version: number }> {
  if (!body.consent?.acknowledged) {
    throw new BulkItemFailure(
      'CONSENT_REQUIRED',
      'Consent to share your details with the other exchange is required for this action.',
    );
  }
  const version = await resolveConsentVersion({
    network: body.source_item.item_network,
    brand: body.consent.brand,
    category: 'action',
    actionType: body.action_type,
    stage: 'exchange_initiate',
  });
  if (version === null) {
    throw new BulkItemFailure(
      'CONSENT_VERSION_UNCONFIGURED',
      `exchange_initiate consent is not configured for ${body.action_type}.`,
    );
  }
  return { consent: body.consent, version };
}

async function recordGuardianInitiateConsent(
  request: FastifyRequest,
  body: PerformBody,
  wardUserId: string,
  guardianGate: GateResult,
  actionId: string,
  stage: 'initiate' | 'exchange_initiate' = 'initiate',
  exchange?: string,
): Promise<void> {
  // Guardian action consent, only after a verified guardian OTP for this
  // action. Same shape as the adult initiate-consent row (see
  // network/action/perform_action.ts), with `source:'guardian'` and the u18
  // metadata tag. Action statements have no u18 variant, so the version
  // comes from the same resolver.
  if (guardianGate.status === 'verified') {
    const guardianVersion = await resolveConsentVersion({
      network: body.source_item.item_network,
      category: 'action',
      actionType: body.action_type,
      stage,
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
      await db.insert(consent_record).values(guardianActionConsentRow({
        actionType: body.action_type,
        actionStage: stage,
        ...(exchange ? { exchange } : {}),
        userId: wardUserId,
        itemId: body.source_item.item_id,
        actionId: actionId,
        network: body.source_item.item_network,
        brand: body.consent?.brand ?? null,
        documentVersion: guardianVersion,
      }));
    } catch (err) {
      // The action already committed at the target instance; throwing would
      // invite a double-submitting retry. Logged for reconciliation instead.
      request.log.error(
        { err, action_id: actionId, ward_user_id: wardUserId },
        'guardian action consent row write FAILED after the action committed — reconcile',
      );
    }
  }
}
