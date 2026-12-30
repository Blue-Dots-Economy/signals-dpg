import z, {
  BulkUpdateActionStatusResponseSchema,
  ProblemOrLegacyResponse,
  UpdateParticipantActionStatusSchema,
} from '@dpg/schemas';
import { DrizzleQueryError } from 'drizzle-orm';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { apiConfig } from '@/config';
import { rolloverCall } from '@/middleware/rollover_call';
import {
  changeActionStatuses,
  type ActionRow,
  type PartyCheck,
  type PartySide,
} from '@/services/actions/change_action_status';
import { requestLedgerContext } from '@/services/consent/request_ledger';
import { guardianGateFailure } from '@/services/guardian_action_gate';
import { minorItemIds } from '@/services/minor_profile';
import { requestActor } from '@/utils/audit_actor';
import { BulkItemFailure, runBulk } from '@/utils/bulk_runner';
import { is_org_member, lookup_participant_age, resolve_service_participant } from './_resolve_service_participant.js';

type UpdateStatusRequest = FastifyRequest<{ Body: unknown[] | Record<string, unknown> }>;

/**
 * POST /api/v1/action/update-status: answers or withdraws requests, one object
 * or a list, for a voice bot acting for the participant each entry names in
 * `acting_as_user_id`. Kept in its old shape until the rollover ends
 * (signals-dpg#1266); everyone else uses `PATCH /api/v1/actions`.
 */
export const update_action_status: FastifyPluginAsyncZod = function (fastify) {
  fastify.route({
    url: '/update-status',
    config: { rbac: { access: 'service' } },
    method: 'POST',
    preHandler: [
      auth_middleware_if_enabled,
      ...rolloverCall({ successor: '/api/v1/voice/requests/{action_id}/status' }),
    ],
    schema: {
      operationId: 'updateActionStatusDeprecated',
      tags: ['action'],
      summary: 'Answer or withdraw requests for a participant (voice bots only)',
      description:
        'Each entry is `{ action_id, action_status, acting_as_user_id, remarks?, consent? }`, checked one by one: a failing entry does not fail the others.',
      deprecated: true,
      security: [{ apiKeyAuth: [] }],
      body: z.union([z.array(z.unknown()), z.looseObject({})]),
      response: {
        200: BulkUpdateActionStatusResponseSchema,
        207: BulkUpdateActionStatusResponseSchema,
        422: BulkUpdateActionStatusResponseSchema,
        400: ProblemOrLegacyResponse,
        401: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
      },
    },
    handler: update_action_status_handler,
  });
  // Plugins return a promise; nothing here awaits (routes register synchronously).
  return Promise.resolve();
};

async function update_action_status_handler(request: UpdateStatusRequest, reply: FastifyReply) {
  const log = logWithoutQueryValues(request.log);
  const entries = Array.isArray(request.body) ? request.body : [request.body];
  const outcome = await runBulk(entries, (raw, index) => changeOne(request, raw, index, log), {
    okStatus: 200,
    maxItems: apiConfig.bulk_max_items,
    onUnexpectedError: (err, index) => log.error({ err, index }, 'action update-status unexpected error'),
  });
  if (outcome.requestError) {
    return reply.code(400).send({ error: outcome.requestError.code, message: outcome.requestError.message });
  }
  return reply.code(outcome.httpStatus!).send({ results: outcome.results, summary: outcome.summary });
}

/** Changes one entry as the person it names. */
async function changeOne(request: UpdateStatusRequest, raw: unknown, index: number, log: FastifyBaseLogger) {
  const parsed = UpdateParticipantActionStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BulkItemFailure(
      'INVALID_PAYLOAD',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const { acting_as_user_id, ...change } = parsed.data;
  if (!acting_as_user_id) {
    throw new BulkItemFailure(
      'ACTING_AS_REQUIRED',
      'acting_as_user_id is required: name the participant whose request to change',
    );
  }
  const participant = await resolve_service_participant({
    acting_org: request.acting_org,
    acting_as_user_id,
    lookup_participant: lookup_participant_age,
    is_org_member,
  });
  if (!participant.ok) throw new BulkItemFailure(participant.error, participant.message);
  if (participant.is_minor) throw minorBlocked();

  let changed = false;
  const outcome = await changeActionStatuses([change], {
    resolveParty: (action, side) => partyOf(participant.user_id, action, side),
    channel: 'external',
    actor: requestActor(request),
    consentContext: requestLedgerContext(request),
    log,
    repeatSucceeds: true,
    firstIndex: index,
    // Runs only when a change is written, so not for a repeat.
    inTransaction: () => {
      changed = true;
      return Promise.resolve();
    },
  });
  const result = outcome.results?.[0];
  if (result?.status !== 'success') {
    throw new BulkItemFailure(
      result?.error ?? 'INTERNAL_SERVER_ERROR',
      result?.message ?? 'An unexpected error occurred.',
      result?.fields,
    );
  }
  if (changed) {
    log.info(
      {
        action_id: result.action_id,
        action_status: result.action_status,
        acting_org_id: participant.audit.performed_by_org_id,
        service_user_id: participant.audit.performed_by_service_user_id,
        participant_user_id: participant.user_id,
      },
      'action status updated on behalf of a participant',
    );
  }
  return {
    action_id: result.action_id,
    action_type: result.action_type,
    action_status: result.action_status,
    update_count: result.update_count,
  };
}

/** The person acts only for a side they own, and never on a minor's profile they hold. */
async function partyOf(userId: string, action: ActionRow, side: PartySide): Promise<PartyCheck> {
  const own =
    side === 'source'
      ? { owner: action.source_item_owner, itemId: action.source_item_id }
      : { owner: action.target_item_owner, itemId: action.target_item_id };
  if (own.owner !== userId) {
    return {
      ok: false,
      failure:
        side === 'source'
          ? new BulkItemFailure('NOT_SOURCE_ITEM_OWNER', 'A request may only be cancelled by the source item owner.')
          : new BulkItemFailure('NOT_TARGET_ITEM_OWNER', 'update-status may only be called by the target item owner.'),
    };
  }
  // The guardian gate looks only at domains that need a guardian's consent.
  if ((await minorItemIds([own.itemId])).size > 0) return { ok: false, failure: minorBlocked() };
  return { ok: true, userId };
}

const minorBlocked = (): BulkItemFailure =>
  guardianGateFailure({ status: 'external_minor_blocked', reason: 'minor' })!;

/** A failed query's error lists its values, the remarks included: log only what kind it was. */
function logWithoutQueryValues(log: FastifyBaseLogger): FastifyBaseLogger {
  return log.child(
    {},
    {
      serializers: {
        err: (err: Error) =>
          err instanceof DrizzleQueryError
            ? { type: err.name, code: (err.cause as { code?: string } | undefined)?.code }
            : { type: err.name, message: err.message, stack: err.stack },
      },
    },
  );
}
