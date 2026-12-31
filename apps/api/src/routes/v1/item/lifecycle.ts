import z, { ItemLifecycleBody, ItemLifecycleResponse, ProblemOrLegacyResponse } from '@dpg/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { rolloverCall } from '@/middleware/rollover_call';
import { CONSENT_WITHDRAWN, PROFILE_CONSENT_WITHDRAWN } from '@/services/consent/account_consent_gate';
import { LIVE_LIMIT_UNPAUSE_MESSAGE, WARD_LIMIT_MESSAGE } from '@/services/item_service';
import {
  changeItemLifecycle,
  LIFECYCLE_REFUSAL_MESSAGES,
  type LifecycleRefusal,
} from '@/services/items/change_lifecycle';
import { requestActor } from '@/utils/audit_actor';
import { is_org_member } from '../action/_resolve_service_participant.js';

const PauseBody = ItemLifecycleBody.extend({ action: ItemLifecycleBody.shape.action.exclude(['retire']) });
type ItemLifecycleRequest = FastifyRequest<{ Body: z.infer<typeof PauseBody> }>;

const LifecycleConflictResponse = z.object({
  error: z.string(),
  message: z.string(),
  // `PROFILE_LIMIT_REACHED` only.
  limit_type: z.literal('live').optional(),
});

/**
 * POST /api/v1/item/lifecycle: pauses or unpauses an item, for a voice bot
 * acting for a `network_service` org. Kept in its old shape until the rollover
 * ends (signals-dpg#1266), except that a bot may not retire; everyone else
 * uses `POST /items/{item_id}/lifecycle`.
 */
export const item_lifecycle: FastifyPluginAsyncZod = function (fastify) {
  fastify.route({
    url: '/lifecycle',
    config: { rbac: { access: 'service' }, voice_allowed: true },
    method: 'POST',
    preHandler: [
      auth_middleware_if_enabled,
      ...rolloverCall({ successor: '/api/v1/voice/profiles/{item_id}/status' }),
    ],
    schema: {
      operationId: 'changeItemLifecycleDeprecated',
      tags: ['item'],
      summary: 'Pause or unpause an item (voice bots only)',
      deprecated: true,
      security: [{ apiKeyAuth: [] }],
      body: PauseBody,
      response: {
        200: ItemLifecycleResponse,
        400: ProblemOrLegacyResponse,
        401: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemOrLegacyResponse,
        409: LifecycleConflictResponse,
        422: ProblemOrLegacyResponse.describe(
          '`CONSENT_REQUIRED` on unpause: consent was withdrawn and must be given again first. The message says which: ' +
            "this profile's, or the platform terms or privacy of the account that owns it.",
        ),
        500: ProblemOrLegacyResponse,
      },
    },
    handler: item_lifecycle_handler,
  });
  // Plugins return a promise; nothing here awaits (routes register synchronously).
  return Promise.resolve();
};

async function item_lifecycle_handler(request: ItemLifecycleRequest, reply: FastifyReply) {
  const { item_id, action } = request.body;
  const { acting_org } = request;
  const forServiceOrg = acting_org?.org_type === 'network_service';
  try {
    // Before the item is read, so the answer says nothing about it.
    if (forServiceOrg && !(await is_org_member(acting_org.service_user_id, acting_org.org_id))) {
      return reply.code(403).send({
        error: 'ACTING_ORG_NOT_MEMBER',
        message: 'the calling service user is not a member of the org named in x-acting-org-id.',
      });
    }
    const result = await changeItemLifecycle({
      item_id,
      action,
      actor: requestActor(request),
      mayChange: () => forServiceOrg,
      log: request.log,
    });
    if (!('lifecycle_status' in result)) {
      const { status, ...body } = refusal(result);
      return reply.code(status).send(body);
    }
    return reply.code(200).send({ item_id: result.item_id, lifecycle_status: result.lifecycle_status });
  } catch (err) {
    request.log.error({ err, item_id, action }, 'Failed to update item lifecycle');
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to update item lifecycle',
    });
  }
}

/** The answer for each refusal, in the shape of the last release. */
function refusal(result: LifecycleRefusal) {
  if ('notFound' in result) return { status: 404, error: 'ITEM_NOT_FOUND', message: 'Item not found' } as const;
  if ('forbidden' in result) {
    return { status: 403, error: 'ITEM_NOT_OWNED_BY_USER', message: 'You do not own this item' } as const;
  }
  if ('consentWithdrawn' in result) {
    return result.consentWithdrawn === 'profile' ? PROFILE_CONSENT_WITHDRAWN : CONSENT_WITHDRAWN;
  }
  if ('liveLimitReached' in result) {
    return {
      status: 409,
      error: 'PROFILE_LIMIT_REACHED',
      limit_type: 'live',
      message: LIVE_LIMIT_UNPAUSE_MESSAGE,
    } as const;
  }
  if ('wardLimitReached' in result) {
    return { status: 409, error: 'GUARDIAN_WARD_LIMIT', message: WARD_LIMIT_MESSAGE() } as const;
  }
  return {
    status: 409,
    error: result.invalidAction === 'PAUSE_NOT_ENABLED' ? 'PAUSE_NOT_ENABLED' : 'INVALID_LIFECYCLE_ACTION',
    message: LIFECYCLE_REFUSAL_MESSAGES[result.invalidAction],
  } as const;
}
