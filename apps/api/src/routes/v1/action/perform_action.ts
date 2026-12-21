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
import { apiConfig, getCurrentApiBaseUrl } from '@/config';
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
  lookup_target_for_acting,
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

const BulkPerformActionBodySchema = z.array(z.unknown());

export const perform_action: FastifyPluginAsyncZod = async function (fastify) {
  // Single-object body: voice tools (Raya/Litwiz) can only send a JSON object.
  fastify.route({
    url: '/perform',
    config: { rbac: { access: 'signed_in' } },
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
    config: { rbac: { access: 'signed_in' } },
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
      source_item: body.source_item,
      lookup_target: lookup_target_for_acting,
    });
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
        source_item: body.source_item,
        lookup_target: lookup_target_for_acting,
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
          channel: request.acting_org ? 'external' : 'self',
          otp: body.guardian_otp,
          log: request.log,
        }));
      const guardianGateFail = guardianGateFailure(guardianGate);
      if (guardianGateFail) throw guardianGateFail;

      let requirementsSnapshot = body.requirements_snapshot;

      try {
        const networkConfig = await getNetworkConfigById(targetItem.item_network);
        const matchedDomain = networkConfig.domains.find(
          (domain) => domain.id === targetItem.item_domain,
        );

        if (!matchedDomain) {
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

        const interaction = getActionInteraction(networkConfig, {
          actionType: body.action_type,
          fromNetwork: sourceItem.item_network,
          fromDomain: sourceItem.item_domain,
          fromItemType: sourceItem.item_type,
          toNetwork: targetItem.item_network,
          toDomain: targetItem.item_domain,
          toItemType: targetItem.item_type,
        });

        if (interaction.reveals_pii_on_status.length > 0 && !body.consent?.acknowledged) {
          throw new BulkItemFailure('CONSENT_REQUIRED', 'Initiator consent acknowledgment required for this action.');
        }

        if (interaction.reveals_pii_on_status.length > 0 && body.consent?.acknowledged) {
          request.log.info(
            {
              side: 'initiator',
              action_type: body.action_type,
              target_item_id: body.target_item.item_id,
              consent_version: body.consent.version,
            },
            'consent recorded',
          );
        }

        requirementsSnapshot = mergeItemStateWithPrivate(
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
      } catch (err) {
        if (err instanceof BulkItemFailure) throw err;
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
        throw new BulkItemFailure(
          'INVALID_ACTION_REQUEST',
          err instanceof Error ? err.message : 'Invalid action request',
          err instanceof JsonSchemaValidationError ? err.fields : undefined,
        );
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
          await db.insert(consent_record).values(guardianActionConsentRow({
            actionType: body.action_type,
            actionStage: 'initiate',
            userId: actor.effective_user_id,
            itemId: body.source_item.item_id,
            actionId: result.action_id,
            network: body.source_item.item_network,
            brand: body.consent?.brand ?? null,
            documentVersion: guardianVersion,
          }));
        } catch (err) {
          // The action already committed at the target instance; throwing would
          // invite a double-submitting retry. Logged for reconciliation instead.
          request.log.error(
            { err, action_id: result.action_id, ward_user_id: actor.effective_user_id },
            'guardian action consent row write FAILED after the action committed — reconcile',
          );
        }
      }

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
