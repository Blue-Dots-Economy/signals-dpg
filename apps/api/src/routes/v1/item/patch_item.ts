import type { FastifyReply, FastifyRequest } from 'fastify';
import { withdrawnConsentRefusal } from '@/services/consent/account_consent_gate';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  GetItemParams,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
  ProblemResponse,
  ProblemWithErrors,
  UpdateItemBodySchema,
  WrittenItemResponse,
} from '@dpg/schemas';
import { ItemServiceError } from '@/services/item_service';
import { updateItem } from '@/services/items/update_item';
import { requestActor } from '@/utils/audit_actor';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler, sendRefusal } from '../accounts/_account_access';
import {
  expectedVersionFor,
  IfMatchHeaders,
  MERGE_PATCH,
  sendWrittenItem,
  toResourceError,
  writableItem,
} from './_item_write';

type PatchItemRequest = FastifyRequest<{ Params: GetItemParams; Body: z.infer<typeof UpdateItemBodySchema> }>;

/**
 * PATCH /api/v1/items/{item_id} (I4, signals-dpg#1060): edit an item with a JSON
 * Merge Patch (RFC 7396) of today's update body; arrays such as
 * `item_locations` are replaced whole. The merge into `item_state` is
 * top-level only: a nested object is replaced, and `null` is stored, not a
 * delete. `If-Match` is required and the write lands only on that version, so
 * a concurrent edit is 412, not lost.
 */
export const patch_item: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'PATCH',
    url: '/:item_id',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
    schema: {
      operationId: 'updateItem',
      tags: ['items'],
      summary: 'Edit an item (JSON Merge Patch, If-Match required)',
      description:
        'The body is merged into the item at the top level. Inside `item_state` the merge is shallow: ' +
        'each top-level key sent replaces the stored value, a nested object is replaced whole, and ' +
        '`null` is stored as a value, not treated as a delete. Arrays such as `item_locations` are replaced whole. ' +
        '`If-Match` takes one strong ETag from the last read, or `*`; a list of ETags is answered 412.',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      consumes: [MERGE_PATCH],
      headers: IfMatchHeaders,
      params: GetItemParams,
      body: UpdateItemBodySchema,
      response: {
        200: WrittenItemResponse,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        409: ProblemResponse,
        412: ProblemResponse,
        415: ProblemResponse,
        422: ProblemWithErrors.describe(
          'A rule failed. `consent_required`: the owner withdrew platform terms or privacy consent on this network; it must be given again first.',
        ),
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    // Before the body is parsed, so any other media type is 415, never a
    // parse or validation error. It also runs before auth: the media type says
    // nothing about the item, and body validation already precedes auth.
    onRequest: async (request, reply) => {
      const type = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
      if (type !== MERGE_PATCH) {
        return sendProblem(request, reply, 415, 'UNSUPPORTED_MEDIA_TYPE', `Send the body as ${MERGE_PATCH}.`);
      }
    },
    handler: patchItemHandler,
  });
};

async function patchItemHandler(request: PatchItemRequest, reply: FastifyReply) {
  const target = await writableItem(request, reply, request.params.item_id, { adminBypass: true });
  if (!target) return reply;
  const precondition = expectedVersionFor(request, target.row.version);
  if (!precondition.ok) return sendRefusal(request, reply, precondition.refusal);
  const withdrawn = await withdrawnConsentRefusal(target.row.created_by, target.row.item_network);
  if (withdrawn) return sendRefusal(request, reply, withdrawn);

  let contactsToCheck: string[];
  try {
    // Access was decided above, so the write is not filtered to an owner again.
    ({ contactsToCheck } = await updateItem({
      itemId: target.row.item_id,
      ownerId: target.row.created_by,
      isAdmin: true,
      body: { item_state: request.body.item_state, item_locations: request.body.item_locations },
      actor: requestActor(request),
      log: request.log,
      expectedVersion: precondition.version,
    }));
  } catch (err) {
    if (!(err instanceof ItemServiceError)) throw err;
    const body = { ...err.details, error: err.errorCode };
    const mapped = toResourceError(err.statusCode, body);
    const error = err.errorCode === 'ITEM_NOT_FOUND_OR_FORBIDDEN' ? 'ITEM_NOT_FOUND' : err.errorCode;
    return sendProblem(request, reply, mapped.status, error, err.message, mapped.errors);
  }
  return sendWrittenItem(request, reply, target.row.item_id, contactsToCheck);
}
