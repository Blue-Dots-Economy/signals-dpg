import z, {
  BulkUpdateActionStatusResponseSchema,
  BulkRequestErrorSchema,
} from '@dpg/schemas';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { BulkItemFailure } from '@/utils/bulk_runner';
import { requestActor } from '@/utils/audit_actor';
import { changeActionStatuses } from '@/services/actions/change_action_status';

const BulkUpdateActionStatusBodySchema = z.array(z.unknown());

export const update_action_status: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/update-status',
    config: { rbac: { access: 'signed_in' } },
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

  const outcome = await changeActionStatuses(request.body, {
    resolveParty: async (action, side) => {
      if (side === 'source') {
        return action.source_item_owner === callerId
          ? { ok: true, userId: callerId }
          : {
              ok: false,
              failure: new BulkItemFailure(
                'NOT_SOURCE_ITEM_OWNER',
                'A request may only be cancelled by the source item owner.',
              ),
            };
      }
      return action.target_item_owner === callerId
        ? { ok: true, userId: callerId }
        : {
            ok: false,
            failure: new BulkItemFailure(
              'NOT_TARGET_ITEM_OWNER',
              'update-status may only be called by the target item owner.',
            ),
          };
    },
    channel: 'self',
    actor: requestActor(request),
    log: request.log,
  });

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
