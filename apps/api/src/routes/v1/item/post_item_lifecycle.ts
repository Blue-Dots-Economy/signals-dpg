import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  ALSO_LEGACY_JSON,
  CreatedItemResponse,
  GetItemParams,
  ItemLifecycleBody,
  PreconditionRequiredResponse,
  ProblemError,
  ProblemOrLegacyResponse,
  ProblemResponse,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { findStoredResponse, saveResponse, sendStored, type IdempotencyScope } from '@/services/idempotency';
import { CONSENT_WITHDRAWN, PROFILE_CONSENT_WITHDRAWN } from '@/services/consent/account_consent_gate';
import { mayActForServiceOrg } from '@/services/authz/org_membership';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { LIVE_LIMIT_UNPAUSE_MESSAGE, WARD_LIMIT_MESSAGE } from '@/services/item_service';
import { eq } from 'drizzle-orm';
import { items } from '@dpg/database';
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

/** 422 with the withdrawn consent named in `errors[]`; shared middleware still answers the older shape. */
const LifecycleRuleProblem = ProblemOrLegacyResponse.extend({ errors: z.array(ProblemError).optional() }).meta({
  [ALSO_LEGACY_JSON]: true,
});

const ACTING_ORG_NOT_MEMBER: Refusal = {
  status: 403,
  error: 'ACTING_ORG_NOT_MEMBER',
  message: 'the calling service user is not a member of the org named in x-acting-org-id.',
};

const ReplayedItem = z.object({ version: z.number().int() });

/**
 * POST /api/v1/items/{item_id}/lifecycle (I6, signals-dpg#1060): pause, unpause
 * or retire an item. Retire is terminal and scrubs the item's personal data.
 * A `network_service` org on its own service token may change any item
 * (end-to-end tests and the voice bot rely on it), so the calling account must
 * belong to the org it names.
 */
export const post_item_lifecycle: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'POST',
    url: '/:item_id/lifecycle',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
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
        422: LifecycleRuleProblem.describe(
          'A rule failed. `consent_required` on unpause: consent was withdrawn and must be given again first. ' +
            '`errors[0].code` says which: `profile_consent_withdrawn` for this profile, ' +
            '`account_consent_withdrawn` for the platform terms or privacy of the account that owns it.',
        ),
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    // Before the handler, so a refused call neither reads the item nor gets a
    // response stored under its Idempotency-Key.
    preHandler: async (request, reply) => {
      if (!(await mayActForServiceOrg(request))) return sendRefusal(request, reply, ACTING_ORG_NOT_MEMBER);
    },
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
      { refusal: refuse },
    ),
  });
};

async function lifecycleHandler(request: LifecycleRequest, reply: FastifyReply, scope: IdempotencyScope | null) {
  const target = await writableItem(request, reply, request.params.item_id, { networkServiceBypass: true });
  if (!target) return reply;

  let body: ReturnType<typeof serialiseItem> | undefined;
  const result = await changeItemLifecycle({
    item_id: target.row.item_id,
    action: request.body.action,
    actor: requestActor(request),
    // Access was decided above.
    mayChange: () => true,
    // Stored in the change's transaction: a retry after commit replays this
    // 200, and a failed save undoes the change instead of answering 500 for it.
    onChanged: async (tx, change) => {
      const [row] = await tx.select().from(items).where(eq(items.item_id, change.item_id)).limit(1);
      if (!row) throw new Error('changed item not found in its own transaction');
      body = serialiseItem(row);
      await saveResponse(tx, scope, 200, body);
    },
    log: request.log,
  });
  if (!('lifecycle_status' in result) || body === undefined) {
    // A retry that raced the first request loses on the item, not on the key:
    // answer it with the first one's stored 200 once that has committed.
    const replayed = scope ? sendStored(reply, await findStoredResponse(db, scope), refuse(request, reply)) : undefined;
    if (replayed) return replayed;
    return sendRefusal(request, reply, 'lifecycle_status' in result ? ITEM_NOT_FOUND : lifecycleRefusal(result));
  }
  return reply.code(200).header('etag', etagFor(body.version)).send(body);
}

const refuse = (request: FastifyRequest, reply: FastifyReply) => (status: number, error: string, message: string) =>
  sendProblem(request, reply, status, error, message);

function lifecycleRefusal(result: LifecycleRefusal): Refusal {
  if ('consentWithdrawn' in result) {
    return result.consentWithdrawn === 'profile'
      ? { ...PROFILE_CONSENT_WITHDRAWN, errors: [{ code: 'profile_consent_withdrawn' }] }
      : { ...CONSENT_WITHDRAWN, errors: [{ code: 'account_consent_withdrawn' }] };
  }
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
