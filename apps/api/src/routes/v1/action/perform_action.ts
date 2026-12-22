import z, {
  PerformActionBodySchema,
  BulkPerformActionResponseSchema,
  BulkRequestErrorSchema,
} from '@dpg/schemas';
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
import { ACTION_WRITES_DEPRECATED_AT, ACTION_WRITES_SUNSET_AT, deprecatedRoute } from '@/utils/deprecation';

// Replaced by POST /api/v1/actions; kept for the voice bot, which sends
// `acting_as_user_id`.
const deprecated = deprecatedRoute({
  deprecatedAt: ACTION_WRITES_DEPRECATED_AT,
  sunsetAt: ACTION_WRITES_SUNSET_AT,
  successor: '/api/v1/actions',
});

const BulkPerformActionBodySchema = z.array(z.unknown());

export const perform_action: FastifyPluginAsyncZod = async function (fastify) {
  // Single-object body: voice tools (Raya/Litwiz) can only send a JSON object.
  fastify.route({
    url: '/perform',
    config: { rbac: { access: 'signed_in' } },
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    onRequest: deprecated,
    schema: {
      tags: ['action'],
      deprecated: true,
      body: PerformActionBodySchema,
      response: {
        201: BulkPerformActionResponseSchema,
        422: BulkPerformActionResponseSchema,
      },
    },
    handler: (request, reply) =>
      runPerformActions([request.body], request, reply),
  });

  // Array body: a genuine batch.
  fastify.route({
    url: '/perform/bulk',
    config: { rbac: { access: 'signed_in' } },
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    onRequest: deprecated,
    schema: {
      tags: ['action'],
      deprecated: true,
      body: BulkPerformActionBodySchema,
      response: {
        201: BulkPerformActionResponseSchema,
        207: BulkPerformActionResponseSchema,
        422: BulkPerformActionResponseSchema,
        400: BulkRequestErrorSchema,
      },
    },
    handler: (request, reply) =>
      runPerformActions(request.body as unknown[], request, reply),
  });
};

async function runPerformActions(
  items: unknown[],
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const outcome = await performActions(items, {
    bodySchema: PerformActionBodySchema,
    resolveActor: async (body) => {
      const actor = await resolve_acting_actor({
        acting_org: request.acting_org,
        request_user_id: request.user?.id,
        acting_as_user_id: body.acting_as_user_id,
        source_item: body.source_item,
        lookup_target: lookup_target_for_acting,
      });
      if (!actor.ok) {
        return { ok: false, failure: new BulkItemFailure(actor.error, action_error_messages[actor.error]) };
      }
      return { ok: true, effective_user_id: actor.effective_user_id, audit: actor.audit };
    },
    channel: request.acting_org ? 'external' : 'self',
    log: request.log,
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
