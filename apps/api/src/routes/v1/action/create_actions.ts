import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  ActionProblemResponse,
  CreatedActionsBatchSchema,
  CreateActionBodySchema,
  CreateActionsBodySchema,
  CreatedActionSchema,
  ProblemOrLegacyResponse,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { resolveCaller } from '@/services/authz/caller';
import { saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { performActions } from '@/services/actions/perform_actions';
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
    config: { rbac: { owner: true, capability: 'profiles.onboard' } },
    schema: {
      operationId: 'createActions',
      tags: ['actions'],
      summary: 'Create an action, or a batch of actions',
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
        422: ActionProblemResponse,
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
  });
  if (outcome.requestError) {
    return sendProblem(request, reply, 400, outcome.requestError.code, outcome.requestError.message);
  }

  // The create is committed by the target instance, outside any transaction
  // here, so the answer is stored after it. A failed save is logged, not
  // answered as 500: the action exists.
  const store = async (status: number, body: unknown) => {
    try {
      await saveResponse(db, scope, status, body);
    } catch (err) {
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
  if (failure || result === undefined || result.status !== 'success') {
    return sendActionProblem(request, reply, failure ?? { error: 'INTERNAL_SERVER_ERROR', message: 'Action not created.' });
  }
  const { index: _index, status: _status, ...created } = result;
  await store(201, created);
  return reply.code(201).header('location', `/api/v1/actions/${created.action_id}`).send(created);
}
