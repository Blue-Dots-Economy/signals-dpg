import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  ActionIdParams,
  ActionProblemResponse,
  ChangedActionStatusesBatchSchema,
  ChangeActionStatusBodySchema,
  ChangeActionStatusesBodySchema,
  ChangedActionStatusSchema,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { resolveCaller, type Caller } from '@/services/authz/caller';
import { findStoredResponse, saveResponse, sendStored, type IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { requestLedgerContext } from '@/services/consent/request_ledger';
import { changeActionStatuses, type StatusChangeOptions } from '@/services/actions/change_action_status';
import { requestActor } from '@/utils/audit_actor';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler } from '../accounts/_account_access';
import { actionAccess } from './_action_access';
import { failureOf, sendActionProblem, standardResults } from './_action_problem';
import { deprecatedRoute, STANDARD_ROUTES_DEPRECATED_AT, STANDARD_ROUTES_SUNSET_AT } from '@/utils/deprecation';

type ChangeBody = z.infer<typeof ChangeActionStatusBodySchema>;
type ChangeRequest = FastifyRequest<{ Params: ActionIdParams; Body: ChangeBody }>;
type ActionIdParams = z.infer<typeof ActionIdParams>;
type BatchRequest = FastifyRequest<{ Body: unknown[] }>;
type EntryShape = NonNullable<StatusChangeOptions['entryShape']>;

export const refuse = (request: FastifyRequest, reply: FastifyReply) => (status: number, error: string, message: string) =>
  sendProblem(request, reply, status, error, message);

/** The 422 of a single status change, which can be `consent_required`. */
export const CONSENT_PROBLEM = ActionProblemResponse.describe(
  'A rule failed. `consent_required`: the receiver consent acknowledgment is missing for a status that shares contact details.',
);

export const PROBLEMS = {
  400: ProblemOrLegacyResponse,
  403: ProblemOrLegacyResponse,
  404: ActionProblemResponse,
  409: ActionProblemResponse,
  422: ActionProblemResponse,
  428: PreconditionRequiredResponse,
  429: ActionProblemResponse,
  500: ProblemOrLegacyResponse,
  503: ProblemOrLegacyResponse,
};

function changeOptions(request: FastifyRequest, caller: Caller, entryShape: EntryShape): StatusChangeOptions {
  const access = actionAccess(caller, request.log);
  return {
    entryShape,
    hiddenFrom: access.hiddenFrom,
    resolveParty: access.resolveParty,
    channel: caller.kind === 'org' ? 'external' : 'self',
    strictEntries: true,
    actor: requestActor(request),
    consentContext: requestLedgerContext(request),
    log: request.log,
    guardianApproved: request.guardian_approved === true,
  };
}

// Replaced by PATCH /api/v1/actions/{action_id} and PATCH /api/v1/actions; kept
// until Signals UI builds older than signals-dpg#1178 are gone.
const deprecated = (successor: string) =>
  deprecatedRoute({ deprecatedAt: STANDARD_ROUTES_DEPRECATED_AT, sunsetAt: STANDARD_ROUTES_SUNSET_AT, successor });

/**
 * POST /api/v1/actions/{action_id}/status (X2) and POST
 * /api/v1/actions/status-changes (X3), signals-dpg#1060: change an action's
 * status as one of its parties. The receiver answers (accept, reject, ...);
 * the sender may cancel until the receiver has answered. An owner acts for
 * the side whose profile they own, an org for the side whose profile is in
 * its custody. An action with neither side within reach answers 404.
 */
export const change_action_status: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'POST',
    url: '/:action_id/status',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
    onRequest: deprecated('/api/v1/actions/{action_id}'),
    schema: {
      deprecated: true,
      operationId: 'changeActionStatus',
      tags: ['actions'],
      summary: "Change an action's status",
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      params: ActionIdParams,
      body: ChangeActionStatusBodySchema,
      response: {
        200: ChangedActionStatusSchema,
        ...PROBLEMS,
        422: CONSENT_PROBLEM,
      },
    },
    errorHandler: accountsErrorHandler,
    // The action is in the path, so it is part of the key's scope.
    handler: withIdempotencyKey<ChangeRequest>(
      (request) => `actions.status:${request.params.action_id}`,
      (request, reply, scope) => changeHandler(request, reply, scope, { ...request.body, action_id: request.params.action_id }, 'action_status'),
      { refusal: refuse },
    ),
  });

  fastify.route({
    method: 'POST',
    url: '/status-changes',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
    onRequest: deprecated('/api/v1/actions'),
    schema: {
      deprecated: true,
      operationId: 'changeActionStatuses',
      tags: ['actions'],
      summary: 'Change the status of a batch of actions',
      description:
        'A batch answer is stored under its Idempotency-Key even when entries failed. When entries answer `guardian_otp_required`, send the follow-up that carries `guardian_otp` with a new Idempotency-Key: the same key with the new body is refused as `idempotency_key_reused`.',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      body: ChangeActionStatusesBodySchema,
      response: { 200: ChangedActionStatusesBatchSchema, ...PROBLEMS },
    },
    errorHandler: accountsErrorHandler,
    handler: withIdempotencyKey<BatchRequest>(
      'actions.status-changes',
      (request, reply, scope) => batchHandler(request, reply, scope, 'action_status'),
      { refusal: refuse },
    ),
  });
};

/**
 * One status change; `entry` carries the action id and is parsed in
 * `entryShape`. With `versionFromIfMatch`, the entry's version came from
 * `If-Match`, so a stale one answers 412 rather than 409.
 */
export async function changeHandler(
  request: FastifyRequest,
  reply: FastifyReply,
  scope: IdempotencyScope | null,
  entry: Record<string, unknown>,
  entryShape: EntryShape,
  versionFromIfMatch = false,
) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendProblem(request, reply, 400, 'MISSING_ACTING_ORG', 'x-acting-org-id is required for a service caller.');
  }
  const outcome = await changeActionStatuses([entry], {
    ...changeOptions(request, caller, entryShape),
    // Stored in the status write's transaction: a retry after commit replays
    // this 200, and a failed save undoes the change.
    inTransaction: (tx, changed) => saveResponse(tx, scope, 200, changed),
  });
  const [result] = outcome.results ?? [];
  if (result?.status === 'success') {
    const { index: _index, status: _status, ...changed } = result;
    return reply.code(200).send(changed);
  }
  // A retry that raced the first request loses on the action (or on the key):
  // answer it with the first one's stored 200 once that has committed.
  const replayed = scope ? sendStored(reply, await findStoredResponse(db, scope), refuse(request, reply)) : undefined;
  if (replayed) return replayed;
  const failure = failureOf(result) ?? { error: 'INTERNAL_SERVER_ERROR', message: 'Status not changed.' };
  if (versionFromIfMatch && failure.error === 'ACTION_CONFLICT') {
    return sendProblem(request, reply, 412, 'PRECONDITION_FAILED', 'The action changed since it was read.');
  }
  return sendActionProblem(request, reply, failure);
}

/** A batch of status changes, one result per entry, parsed in `entryShape`. */
export async function batchHandler(
  request: FastifyRequest<{ Body: unknown[] }>,
  reply: FastifyReply,
  scope: IdempotencyScope | null,
  entryShape: EntryShape,
) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendProblem(request, reply, 400, 'MISSING_ACTING_ORG', 'x-acting-org-id is required for a service caller.');
  }
  const outcome = await changeActionStatuses(request.body, changeOptions(request, caller, entryShape));
  if (outcome.requestError) {
    return sendProblem(request, reply, 400, outcome.requestError.code, outcome.requestError.message);
  }
  const body = { results: standardResults(outcome.results), summary: outcome.summary };
  // Each entry commits on its own, so the batch answer is stored after them.
  try {
    await saveResponse(db, scope, 200, body);
  } catch (err) {
    request.log.error({ err }, 'storing the idempotent answer for a status-change batch failed');
  }
  return reply.code(200).send(body);
}
