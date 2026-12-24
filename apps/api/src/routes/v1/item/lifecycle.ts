import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, { ItemLifecycleBody, ItemLifecycleResponse } from '@dpg/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { acting_org_preHandler_optional } from '@/middleware/acting_org_optional';
import {
  changeItemLifecycle,
  LIFECYCLE_REFUSAL_MESSAGES,
} from '@/services/items/change_lifecycle';
import { LIVE_LIMIT_UNPAUSE_MESSAGE, WARD_LIMIT_MESSAGE } from '@/services/item_service';
import { requestActor } from '@/utils/audit_actor';

type ItemLifecycleRequest = FastifyRequest<{
  Body: z.infer<typeof ItemLifecycleBody>;
}>;

export const item_lifecycle: FastifyPluginAsyncZod = async function (fastify) {
  // Order matters: auth populates `request.user`, which
  // acting_org_preHandler_optional reads. The per-route preHandler below is an
  // idempotent second pass kept for readability.
  fastify.addHook('preHandler', auth_middleware_if_enabled);
  fastify.addHook('preHandler', acting_org_preHandler_optional);

  fastify.route({
    url: '/lifecycle',
    config: { rbac: { access: 'signed_in' } },
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['item'],
      body: ItemLifecycleBody,
      response: {
        200: ItemLifecycleResponse,
      },
    },
    handler: item_lifecycle_handler,
  });
};

const item_lifecycle_handler = async (
  request: ItemLifecycleRequest,
  reply: FastifyReply,
) => {
  const callerId = request.user?.id;

  if (!callerId) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required',
    });
  }
  const actor = requestActor(request);

  const isNetworkService = request.acting_org?.org_type === 'network_service';
  const { item_id, action } = request.body;

  try {
    const result = await changeItemLifecycle({
      item_id,
      action,
      actor,
      mayChange: (createdBy) => createdBy === callerId || isNetworkService,
      log: request.log,
    });

    if ('notFound' in result) {
      return reply.code(404).send({
        error: 'ITEM_NOT_FOUND',
        message: 'Item not found',
      });
    }

    if ('forbidden' in result) {
      return reply.code(403).send({
        error: 'ITEM_NOT_OWNED_BY_USER',
        message: 'You do not own this item',
      });
    }

    if ('liveLimitReached' in result) {
      return reply.code(409).send({
        error: 'PROFILE_LIMIT_REACHED',
        limit_type: 'live',
        message: LIVE_LIMIT_UNPAUSE_MESSAGE,
      });
    }

    if ('wardLimitReached' in result) {
      return reply.code(409).send({ error: 'GUARDIAN_WARD_LIMIT', message: WARD_LIMIT_MESSAGE() });
    }

    if ('invalidAction' in result) {
      return reply.code(409).send({
        error:
          result.invalidAction === 'PAUSE_NOT_ENABLED'
            ? 'PAUSE_NOT_ENABLED'
            : 'INVALID_LIFECYCLE_ACTION',
        message: LIFECYCLE_REFUSAL_MESSAGES[result.invalidAction],
      });
    }

    // Transitions are not yet emitted as audit/telemetry events;
    // `previous_status` is carried on `result` for that emitter.

    const {
      item_network: _n,
      item_domain: _d,
      item_type: _t,
      previous_status: _p,
      retired: _r,
      counterparties: _c,
      ...responseBody
    } = result;
    return reply.code(200).send(responseBody);
  } catch (err) {
    request.log.error({ err, item_id, action }, 'Failed to update item lifecycle');

    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to update item lifecycle',
    });
  }
};
