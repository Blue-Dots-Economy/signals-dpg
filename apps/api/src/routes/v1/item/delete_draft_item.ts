import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, { GetItemParams, PreconditionRequiredResponse, ProblemOrLegacyResponse, ProblemResponse } from '@dpg/schemas';
import { deleteItem } from '@/services/items/delete_item';
import { requestActor } from '@/utils/audit_actor';
import { accountsErrorHandler, sendRefusal, type Refusal } from '../accounts/_account_access';
import { ITEM_NOT_FOUND } from './_item_read';
import { expectedVersionFor, IfMatchHeaders, VERSION_MISMATCH, writableItem } from './_item_write';

type DeleteItemRequest = FastifyRequest<{ Params: GetItemParams }>;

const ITEM_NOT_DRAFT: Refusal = {
  status: 409,
  error: 'ITEM_NOT_DRAFT',
  message: 'Only a draft can be deleted. Retire a live or paused profile instead.',
};

/**
 * DELETE /api/v1/items/{item_id} (I5, signals-dpg#1060): hard-delete a draft.
 * A live or paused profile has been visible to others, so it is retired
 * (`POST /items/{item_id}/lifecycle`), which keeps the record and scrubs it.
 */
export const delete_draft_item: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'DELETE',
    url: '/:item_id',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
    schema: {
      operationId: 'deleteItem',
      tags: ['items'],
      summary: 'Delete a draft item (If-Match required)',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IfMatchHeaders,
      params: GetItemParams,
      response: {
        204: z.null().describe('Deleted.'),
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        409: ProblemResponse,
        412: ProblemResponse,
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: deleteDraftItemHandler,
  });
};

async function deleteDraftItemHandler(request: DeleteItemRequest, reply: FastifyReply) {
  const target = await writableItem(request, reply, request.params.item_id);
  if (!target) return reply;
  const precondition = expectedVersionFor(request, target.row.version);
  if (!precondition.ok) return sendRefusal(request, reply, precondition.refusal);
  if (target.row.lifecycle_status !== 'draft') return sendRefusal(request, reply, ITEM_NOT_DRAFT);

  // Version and status are checked again under the row lock, so a change made
  // since the read above is refused, not deleted.
  const outcome = await deleteItem({
    itemId: target.row.item_id,
    actor: requestActor(request),
    log: request.log,
    draftOnly: true,
    expectedVersion: precondition.version,
  });
  if (outcome === 'deleted') return reply.code(204).send();
  if (outcome === 'not_draft') return sendRefusal(request, reply, ITEM_NOT_DRAFT);
  if (outcome === 'version_mismatch') return sendRefusal(request, reply, VERSION_MISMATCH);
  return sendRefusal(request, reply, ITEM_NOT_FOUND);
}
