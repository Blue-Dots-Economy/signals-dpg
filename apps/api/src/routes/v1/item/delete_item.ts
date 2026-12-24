import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, { UpdateItemParamsSchema } from '@dpg/schemas';
import { FastifyReply, FastifyRequest } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { deleteItem } from '@/services/items/delete_item';
import { requestActor } from '@/utils/audit_actor';

type DeleteItemRequest = FastifyRequest<{
  Params: z.infer<typeof UpdateItemParamsSchema>;
}>;

export const delete_item: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    method: 'DELETE',
    url: '/:itemId',
    config: { rbac: { access: 'signed_in' } },
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['item'],
      params: UpdateItemParamsSchema,
      response: {
        204: z.null(),
      },
    },
    handler: delete_item_handler,
  });
};

/**
 * Owner-only hard delete (`items.created_by = request.user.id`); admins get
 * no bypass here.
 *
 * Returns 204 No Content on success, 404 when the row does not exist or
 * belongs to another user (same envelope so the endpoint never leaks the
 * existence of someone else's row).
 */
export const delete_item_handler = async (
  request: DeleteItemRequest,
  reply: FastifyReply
) => {
  const { itemId } = request.params;
  const callerId = request.user?.id;

  if (!callerId) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required to delete an item',
    });
  }

  try {
    const outcome = await deleteItem({ itemId, ownerId: callerId, actor: requestActor(request), log: request.log });
    if (outcome !== 'deleted') {
      return reply.code(404).send({
        error: 'ITEM_NOT_FOUND_OR_FORBIDDEN',
        message: 'Item not found or does not belong to the authenticated user',
      });
    }

    return reply.code(204).send();
  } catch (err) {
    request.log.error({ err, itemId }, 'Failed to delete item');
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to delete item',
    });
  }
};
