import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  ActionProblemResponse,
  CreatedActionsBatchSchema,
  CreateActionBodySchema,
  CreateActionsBodySchema,
  CreatedActionSchema,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { resolveCaller } from '@/services/authz/caller';
import {
  findStoredResponse,
  isIdempotencyConflict,
  saveResponse,
  sendStored,
  type IdempotencyScope,
} from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { performActions } from '@/services/actions/perform_actions';
import { requestActor } from '@/utils/audit_actor';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler } from '../accounts/_account_access';
import { actorFromSource } from './_action_access';
import { failureOf, sendActionProblem, standardResults } from './_action_problem';

type CreateActionsBody = z.infer<typeof CreateActionsBodySchema>;
type CreateRequest = FastifyRequest<{ Body: CreateActionsBody }>;

const refuse = (request: FastifyRequest, reply: FastifyReply) => (status: number, error: string, message: string) =>
  sendProblem(request, reply, status, error, message);

/**
 * POST /api/v1/actions (X1, signals-dpg#1060): create one action (object body,
 * `201`) or a batch (array body, `200` with a result per entry). The action is
 * performed from the source profile, as its owner: the owner themself, or an
 * org whose custody covers that profile. There is no "on behalf of" field.
 */
export const create_actions: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'POST',
    url: '',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
    schema: {
      operationId: 'createActions',
      tags: ['actions'],
      summary: 'Create an action, or a batch of actions',
      description:
        'An object body creates one action (`201`, or a problem). An array body answers `200` with a result per entry. ' +
        'A batch answer is stored under its Idempotency-Key even when entries failed. When entries answer `guardian_otp_required`, send the follow-up that carries `guardian_otp` with a new Idempotency-Key: the same key with the new body is refused as `idempotency_key_reused`.',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      body: CreateActionsBodySchema,
      response: {
        200: CreatedActionsBatchSchema,
        201: CreatedActionSchema,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ActionProblemResponse,
        409: ActionProblemResponse,
        422: ActionProblemResponse.describe(
          'An object body was refused. `consent_required`: the initiator consent acknowledgment is missing for a contact-sharing action, or the source owner withdrew platform terms or privacy consent. An array body reports this per entry.',
        ),
        428: PreconditionRequiredResponse,
        429: ActionProblemResponse,
        500: ProblemOrLegacyResponse,
        502: ActionProblemResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    // A replayed create (Idempotency-Key) carries the stored body only; its
    // Location is rebuilt from it, as on the first response.
    preSerialization: async (_request, reply, payload) => {
      if (reply.getHeader('idempotent-replayed') === 'true' && reply.statusCode === 201) {
        const replayed = CreatedActionSchema.safeParse(payload);
        if (replayed.success) reply.header('location', `/api/v1/actions/${replayed.data.action_id}`);
      }
      return payload;
    },
    handler: withIdempotencyKey<CreateRequest>('actions.create', createHandler, { refusal: refuse }),
  });
};

async function createHandler(request: CreateRequest, reply: FastifyReply, scope: IdempotencyScope | null) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendProblem(request, reply, 400, 'MISSING_ACTING_ORG', 'x-acting-org-id is required for a service caller.');
  }
  const body = request.body;
  const batch = Array.isArray(body);
  const outcome = await performActions(Array.isArray(body) ? body : [body], {
    bodySchema: CreateActionBodySchema,
    resolveActor: actorFromSource(caller, request.acting_org, request.log),
    channel: caller.kind === 'org' ? 'external' : 'self',
    log: request.log,
    guardianApproved: request.guardian_approved === true,
    actor: requestActor(request),
  });
  if (outcome.requestError) {
    return sendProblem(request, reply, 400, outcome.requestError.code, outcome.requestError.message);
  }

  // The create is committed by the target instance, outside any transaction
  // here, so the answer is stored after it. A save that loses to a concurrent
  // request with the same key propagates, so `withIdempotencyKey` replays the
  // winner's answer. Any other failed save is logged, not answered as 500: the
  // action exists.
  const store = async (status: number, body: unknown) => {
    try {
      await saveResponse(db, scope, status, body);
    } catch (err) {
      if (isIdempotencyConflict(err)) throw err;
      request.log.error({ err }, 'storing the idempotent answer for POST /actions failed');
    }
  };

  if (batch) {
    const answer = { results: standardResults(outcome.results), summary: outcome.summary };
    await store(200, answer);
    return reply.code(200).send(answer);
  }

  const [result] = outcome.results ?? [];
  const failure = failureOf(result);
  if (failure || result?.status !== 'success') {
    // A concurrent request with the same key may have made this action: the
    // pair cap then refuses this one. Answer with its stored answer instead.
    const replayed = scope
      ? await replayTwin(request, reply, scope, failure?.error === 'ACTION_LIMIT_REACHED')
      : undefined;
    if (replayed) return replayed;
    return sendActionProblem(request, reply, failure ?? { error: 'INTERNAL_SERVER_ERROR', message: 'Action not created.' });
  }
  const { index: _index, status: _status, ...created } = result;
  await store(201, created);
  return reply.code(201).header('location', `/api/v1/actions/${created.action_id}`).send(created);
}

// How long a create refused by the pair cap waits for a same-key twin to store
// its answer. The twin holds the pair lock until its action commits, so by the
// time this request is refused the twin is only a relay response and one insert
// away from storing it.
const TWIN_WAIT_ATTEMPTS = 10;
const TWIN_WAIT_MS = 50;

/** Replays a stored answer for this key, waiting briefly for one when a twin may still be storing it. */
async function replayTwin(request: CreateRequest, reply: FastifyReply, scope: IdempotencyScope, wait: boolean) {
  const attempts = wait ? TWIN_WAIT_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, TWIN_WAIT_MS));
    const replayed = sendStored(reply, await findStoredResponse(db, scope), refuse(request, reply));
    if (replayed) return replayed;
  }
  return undefined;
}
