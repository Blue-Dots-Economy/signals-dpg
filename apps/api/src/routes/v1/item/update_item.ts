import { type FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import z, {
  ItemResponseSchema,
  UpdateItemBodySchema,
  UpdateItemParamsSchema,
} from '@dpg/schemas';
import { FastifyReply, FastifyRequest } from 'fastify';
import { DrizzleQueryError } from 'drizzle-orm';
import { DatabaseError } from '@dpg/database';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { requestActor } from '@/utils/audit_actor';
import { ItemServiceError, liveLimitMessage } from '@/services/item_service';
import { updateItem } from '@/services/items/update_item';
import { decryptItemPrivate } from '@/utils/item_decrypt';

type UpdateItemRequest = FastifyRequest<{
  Params: z.infer<typeof UpdateItemParamsSchema>;
  Body: z.infer<typeof UpdateItemBodySchema>;
}>;

// Callback-style: registering a route is synchronous, so there is nothing to
// await (an async plugin with no await is Sonar S7503).
export const update_item: FastifyPluginCallbackZod = function (fastify, _opts, done) {
  fastify.route({
    method: 'PATCH',
    url: '/:itemId',
    config: { rbac: { access: 'signed_in' } },
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['item'],
      params: UpdateItemParamsSchema,
      body: UpdateItemBodySchema,
      response: {
        200: z.object({
          item: ItemResponseSchema,
          // Present only when the live profile limit kept the profile in draft.
          message: z.string().optional(),
        }),
      },
    },
    handler: update_item_handler,
  });
  done();
};

export const update_item_handler = async (
  request: UpdateItemRequest,
  reply: FastifyReply
) => {
  const { itemId } = request.params;
  const body = request.body;
  const callerId = request.user?.id;
  const isAdmin = request.user?.role === 'admin';

  if (!callerId) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required to update an item',
    });
  }

  try {
    const { row: updated, blockedByLiveLimit } = await updateItem({
      itemId,
      ownerId: callerId,
      isAdmin,
      body: { item_state: body.item_state, item_locations: body.item_locations },
      actor: requestActor(request),
      log: request.log,
    });

    // Surface real (decrypted) private values to the owner.
    const { mergedState } = decryptItemPrivate({
      item_state: updated.item_state as Record<string, unknown>,
      item_private_state: updated.item_private_state,
    });
    const { item_private_state: _drop, ...rest } = updated;

    return reply.code(200).send({
      item: { ...rest, item_state: mergedState },
      ...liveLimitMessage({ blockedByLiveLimit }),
    });
  } catch (err) {
    if (err instanceof ItemServiceError) {
      // `details` (e.g. INVALID_ITEM_STATE's per-field `fields`) spread first so
      // it can never override the error code or message — as create does.
      return reply.code(err.statusCode).send({
        ...err.details,
        error: err.errorCode,
        message: err.message,
      });
    }
    if (err instanceof DrizzleQueryError) {
      const cause = err.cause;
      if (cause instanceof DatabaseError && cause.code === '22P02') {
        return reply.code(400).send({
          error: 'INVALID_INPUT',
          message: 'Invalid value provided',
        });
      }
    }
    request.log.error({ err, itemId }, 'Failed to update item');
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to update item',
    });
  }
};
