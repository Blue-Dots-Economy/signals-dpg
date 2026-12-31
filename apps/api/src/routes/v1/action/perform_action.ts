import { PerformActionBodySchema, BulkPerformActionResponseSchema, ProblemResponse } from '@dpg/schemas';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import {
  resolve_acting_actor,
  action_error_messages,
  lookup_target_for_acting,
} from './_resolve_acting_actor.js';
import { BulkItemFailure } from '@/utils/bulk_runner';
import { performActions } from '@/services/actions/perform_actions';
import { deprecatedRoute, STANDARD_ROUTES_DEPRECATED_AT, STANDARD_ROUTES_SUNSET_AT } from '@/utils/deprecation';
import { resolveCaller } from '@/services/authz/caller';
import { checkProfileReach } from '@/services/authz/profile_reach';
import { requestActor } from '@/utils/audit_actor';
import { sendProblem } from '@/utils/problem';
import { isServiceCaller } from '@/utils/service_caller';

// Replaced by POST /api/v1/actions; kept for service callers only (the voice
// bot), which send `acting_as_user_id` (signals-dpg#1060 decision 11, #1105).
const deprecated = deprecatedRoute({
  deprecatedAt: STANDARD_ROUTES_DEPRECATED_AT,
  sunsetAt: STANDARD_ROUTES_SUNSET_AT,
  successor: '/api/v1/actions',
});

export const perform_action: FastifyPluginAsyncZod = async function (fastify) {
  // Single-object body: voice tools (Raya/Litwiz) can only send a JSON object.
  fastify.route({
    url: '/perform',
    config: { rbac: { access: 'service' }, voice_allowed: true },
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    onRequest: deprecated,
    schema: {
      operationId: 'performActionDeprecated',
      tags: ['action'],
      deprecated: true,
      security: [{ apiKeyAuth: [] }],
      body: PerformActionBodySchema,
      response: {
        201: BulkPerformActionResponseSchema,
        403: ProblemResponse,
        422: BulkPerformActionResponseSchema,
      },
    },
    handler: async (request, reply) => {
      if (!isServiceCaller(request)) {
        sendProblem(
          request,
          reply,
          403,
          'SERVICE_CALLER_REQUIRED',
          'This deprecated route is for service callers; use POST /api/v1/actions.',
        );
        return;
      }
      await runPerformActions([request.body], request, reply);
    },
  });
};

async function runPerformActions(
  items: unknown[],
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const caller = resolveCaller(request);
  const outcome = await performActions(items, {
    bodySchema: PerformActionBodySchema,
    resolveActor: async (body) => {
      const actor = await resolve_acting_actor({
        acting_org: request.acting_org,
        request_user_id: request.user?.id,
        acting_as_user_id: body.acting_as_user_id,
        source_item: body.source_item,
        lookup_target: lookup_target_for_acting,
        check_custody: async (profile) =>
          caller.kind === 'org' ? checkProfileReach(caller, profile, request.log) : 'not_found',
        scope: caller.kind === 'org' ? caller.scope : { kind: 'missing' },
      });
      if (!actor.ok) {
        return { ok: false, failure: new BulkItemFailure(actor.error, action_error_messages[actor.error]) };
      }
      return { ok: true, effective_user_id: actor.effective_user_id, audit: actor.audit };
    },
    channel: request.acting_org ? 'external' : 'self',
    log: request.log,
    actor: requestActor(request),
  });

  if (outcome.requestError) {
    return reply.code(400).send({
      error: outcome.requestError.code,
      message: outcome.requestError.message,
    });
  }

  return reply.code(outcome.httpStatus!).send({
    results: outcome.results,
    summary: outcome.summary,
  });
}
