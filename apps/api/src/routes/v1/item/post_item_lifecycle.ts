import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  CreatedItemResponse,
  GetItemParams,
  ItemLifecycleBody,
  ProblemOrLegacyResponse,
  ProblemResponse,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { LIVE_LIMIT_UNPAUSE_MESSAGE, WARD_LIMIT_MESSAGE } from '@/services/item_service';
import { readItemById } from '@/services/items/item_list_query';
import { serialiseItem } from '@/services/items/read_items';
import {
  changeItemLifecycle,
  LIFECYCLE_REFUSAL_MESSAGES,
  type LifecycleRefusal,
} from '@/services/items/change_lifecycle';
import { requestActor } from '@/utils/audit_actor';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler, etagFor, sendRefusal, type Refusal } from '../accounts/_account_access';
import { ITEM_NOT_FOUND } from './_item_read';
import { writableItem } from './_item_write';

const LifecycleChangeBody = ItemLifecycleBody.pick({ action: true });
type LifecycleChangeBody = z.infer<typeof LifecycleChangeBody>;
type LifecycleRequest = FastifyRequest<{ Params: GetItemParams; Body: LifecycleChangeBody }>;

const ReplayedItem = z.object({ version: z.number().int() });

/**
 * POST /api/v1/items/{item_id}/lifecycle (I6, signals-dpg#1060): pause, unpause
 * or retire an item. Retire is terminal and scrubs the item's personal data.
 * A `network_service` org on its own service token may change any item, as on
 * `/item/lifecycle` (end-to-end tests and the voice bot rely on it).
 */
export const post_item_lifecycle: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'POST',
    url: '/:item_id/lifecycle',
    config: { rbac: { owner: true, capability: 'profiles.onboard' } },
    schema: {
      operationId: 'changeItemLifecycle',
      tags: ['items'],
      summary: 'Pause, unpause or retire an item',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      params: GetItemParams,
      body: LifecycleChangeBody,
      response: {
        200: CreatedItemResponse,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        409: ProblemOrLegacyResponse,
        422: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    // A replayed response (Idempotency-Key) carries the stored body only; its
    // ETag is rebuilt from it, as on the first response.
    preSerialization: async (_request, reply, payload) => {
      if (reply.getHeader('idempotent-replayed') === 'true' && reply.statusCode < 300) {
        const replayed = ReplayedItem.safeParse(payload);
        if (replayed.success) reply.header('etag', etagFor(replayed.data.version));
      }
      return payload;
    },
    // The item is in the path, so it is part of the key's scope: one key sent
    // for two items is two changes, not a reuse.
    handler: withIdempotencyKey<LifecycleRequest>(
      (request) => `items.lifecycle:${request.params.item_id}`,
      (request, reply, scope) => lifecycleHandler(request, reply, scope),
      {
        refusal: (request, reply) => (status, error, message) =>
          sendProblem(request, reply, status, error, message),
      },
    ),
  });
};

async function lifecycleHandler(request: LifecycleRequest, reply: FastifyReply, scope: IdempotencyScope | null) {
  const target = await writableItem(request, reply, request.params.item_id, { networkServiceMinors: true });
  if (!target) return reply;

  const result = await changeItemLifecycle({
    item_id: target.row.item_id,
    action: request.body.action,
    actor: requestActor(request),
    // Access was decided above.
    mayChange: () => true,
    log: request.log,
  });
  if (!('lifecycle_status' in result)) return sendRefusal(request, reply, lifecycleRefusal(result));

  const row = await readItemById(target.row.item_id);
  if (!row) return sendRefusal(request, reply, ITEM_NOT_FOUND);
  const body = serialiseItem(row);
  await saveResponse(db, scope, 200, body);
  return reply.code(200).header('etag', etagFor(row.version)).send(body);
}

function lifecycleRefusal(result: LifecycleRefusal): Refusal {
  if ('liveLimitReached' in result) {
    return { status: 409, error: 'PROFILE_LIMIT_REACHED', message: LIVE_LIMIT_UNPAUSE_MESSAGE };
  }
  if ('wardLimitReached' in result) {
    return { status: 409, error: 'GUARDIAN_WARD_LIMIT', message: WARD_LIMIT_MESSAGE() };
  }
  if ('invalidAction' in result) {
    const message = LIFECYCLE_REFUSAL_MESSAGES[result.invalidAction];
    if (result.invalidAction === 'ALREADY_RETIRED') return { status: 409, error: 'ITEM_RETIRED', message };
    if (result.invalidAction === 'PAUSE_NOT_ENABLED') return { status: 409, error: 'PAUSE_NOT_ENABLED', message };
    return { status: 409, error: 'INVALID_TRANSITION', message };
  }
  // notFound (deleted since the access check) or forbidden (not reachable here).
  return ITEM_NOT_FOUND;
}
