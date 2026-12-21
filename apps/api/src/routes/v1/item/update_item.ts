import { type FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import z, {
  ItemResponseSchema,
  UpdateItemBodySchema,
  UpdateItemParamsSchema,
} from '@dpg/schemas';
import { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { DrizzleQueryError } from 'drizzle-orm';
import { DatabaseError } from '@dpg/database';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { requestActor } from '@/utils/audit_actor';
import { publishItemEvent } from '@/utils/publish_item_event';
import { updateItemInternal, ItemServiceError, liveLimitMessage } from '@/services/item_service';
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
    // updateItemInternal opens its own short transaction for the lock and write.
    const { row: updated, blockedByLiveLimit, changed } = await updateItemInternal(
      db,
      itemId,
      callerId,
      isAdmin,
      { item_state: body.item_state, item_locations: body.item_locations },
      { actor: requestActor(request), log: request.log },
    );

    await publishItemEvent(
      {
        item_network: updated.item_network,
        item_domain: updated.item_domain,
        item_type: updated.item_type,
        item_id: updated.item_id,
        op: 'upsert',
      },
      request.log,
    );

    await invalidateItemFetchCache(updated.item_network, updated.item_domain).catch(
      (err) => request.log.warn({ err }, 'cache invalidation after update failed'),
    );

    // Owner-facing update email. Fire-and-forget after commit.
    // Lazy-imported to keep the notification chain out of the static graph.
    // A no-op save (e.g. re-saving a draft to retry the live limit) sends nothing.
    if (changed) {
      void import('@/notifications/notify_item_lifecycle')
        .then(({ dispatchItemLifecycleNotification }) =>
          dispatchItemLifecycleNotification(
            {
              op: 'update',
              ownerId: updated.created_by,
              itemId: updated.item_id,
              domain: updated.item_domain,
              network: updated.item_network,
            },
            request.log,
          ),
        )
        .catch((err) => request.log.warn({ err }, 'item-lifecycle notify (update) failed'));
    }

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
