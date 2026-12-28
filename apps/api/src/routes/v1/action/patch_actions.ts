import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  ActionIdParams,
  PatchActionBodySchema,
  PatchActionsBodySchema,
  PatchedActionsBatchSchema,
  PatchedActionSchema,
  ProblemResponse,
} from '@dpg/schemas';
import type { IdempotencyScope } from '@/services/idempotency';
import { sendProblem } from '@/utils/problem';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { accountsErrorHandler, parseIfMatch } from '../accounts/_account_access';
import { batchHandler, changeHandler, CONSENT_PROBLEM, PROBLEMS, refuse } from './change_action_status';

type PatchRequest = FastifyRequest<{
  Params: z.infer<typeof ActionIdParams>;
  Body: z.infer<typeof PatchActionBodySchema>;
}>;
type PatchBatchRequest = FastifyRequest<{ Body: unknown[] }>;

const IfMatchHeaders = IdempotencyHeaders.extend({
  'if-match': z
    .string()
    .optional()
    .meta({ description: 'The action\'s version as an ETag (`"3"`), from the last change answer; `*` or absent changes it whatever its version.' }),
});

/**
 * PATCH /api/v1/actions/{action_id} and PATCH /api/v1/actions (signals-dpg#1178):
 * change an action's status as one of its parties, with `status` and `remarks`.
 * The same service as the `POST .../status` routes they replace: the
 * interaction rules, consent and guardian gates, events and notifications are
 * unchanged. A batch entry may carry the action's `version`; a change made
 * since answers `action_conflict` for that entry only. The single change takes
 * the version as `If-Match` (412 when stale). Neither is required yet: action
 * reads do not carry a version, and the status rules already refuse a change
 * that no longer applies.
 */
export const patch_actions: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'PATCH',
    url: '/:action_id',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
    schema: {
      operationId: 'patchAction',
      tags: ['actions'],
      summary: "Change an action's status",
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IfMatchHeaders,
      params: ActionIdParams,
      // JSON Merge Patch (RFC 7396); plain application/json is accepted too.
      consumes: ['application/merge-patch+json', 'application/json'],
      body: PatchActionBodySchema,
      response: { 200: PatchedActionSchema, ...PROBLEMS, 412: ProblemResponse, 422: CONSENT_PROBLEM },
    },
    errorHandler: accountsErrorHandler,
    // The action is in the path, so it is part of the key's scope.
    handler: withIdempotencyKey<PatchRequest>(
      (request) => `actions.patch:${request.params.action_id}`,
      patchOne,
      { refusal: refuse },
    ),
  });

  fastify.route({
    method: 'PATCH',
    url: '',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
    schema: {
      operationId: 'patchActions',
      tags: ['actions'],
      summary: 'Change the status of a batch of actions',
      description:
        'Each entry is `{ action_id, status, remarks?, version?, consent?, guardian_otp? }`, checked one by one: a failing entry does not fail the others. A batch answer is stored under its Idempotency-Key even when entries failed. When entries answer `guardian_otp_required`, send the follow-up that carries `guardian_otp` with a new Idempotency-Key.',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      consumes: ['application/merge-patch+json', 'application/json'],
      body: PatchActionsBodySchema,
      response: { 200: PatchedActionsBatchSchema, ...PROBLEMS },
    },
    errorHandler: accountsErrorHandler,
    handler: withIdempotencyKey<PatchBatchRequest>(
      'actions.patch',
      (request, reply, scope) => batchHandler(request, reply, scope, 'status'),
      { refusal: refuse },
    ),
  });
};

async function patchOne(request: PatchRequest, reply: FastifyReply, scope: IdempotencyScope | null) {
  const ifMatch = parseIfMatch(request.headers['if-match']);
  if (ifMatch.kind === 'version' && ifMatch.version === null) {
    return sendProblem(request, reply, 412, 'PRECONDITION_FAILED', 'If-Match is not a version of this action.');
  }
  const version = ifMatch.kind === 'version' ? { version: ifMatch.version } : {};
  const entry = { ...request.body, action_id: request.params.action_id, ...version };
  return changeHandler(request, reply, scope, entry, 'status', ifMatch.kind === 'version');
}
