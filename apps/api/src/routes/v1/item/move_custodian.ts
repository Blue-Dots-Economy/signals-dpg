import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { MoveCustodianBody, MoveCustodianResponse, ProblemDetails } from '@dpg/schemas';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { acting_org_preHandler } from '@/middleware/acting_org';
import { moveCustodian } from '@/services/items/move_custodian';
import { publishItemEvent } from '@/utils/publish_item_event';
import { isServiceCaller } from '@/utils/service_caller';
import { sendProblem } from '@/utils/problem';

type MoveCustodianRequest = FastifyRequest<{ Body: MoveCustodianBody }>;

/**
 * POST /api/v1/item/custodian: hands one profile to another custodian org.
 *
 * Only aggregator-dpg calls this, as a service acting for an aggregator org;
 * it decides which org may receive the profile (Signals holds no org tree).
 * Moving to the current custodian is a no-op that answers 200 with
 * `changed: false`, so a retry is safe.
 */
export const move_custodian: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'POST',
    url: '/custodian',
    preHandler: [auth_middleware_if_enabled, acting_org_preHandler],
    config: { rbac: { capability: 'profiles.move' } },
    schema: {
      operationId: 'moveItemCustodian',
      tags: ['item'],
      summary: 'Move one profile to another custodian org',
      security: [{ apiKeyAuth: [] }],
      body: MoveCustodianBody,
      response: {
        200: MoveCustodianResponse,
        403: ProblemDetails,
        404: ProblemDetails,
        409: ProblemDetails,
        422: ProblemDetails,
      },
    },
    handler: moveCustodianHandler,
  });
};

async function moveCustodianHandler(request: MoveCustodianRequest, reply: FastifyReply) {
  if (!isServiceCaller(request) || request.acting_org?.org_type !== 'aggregator') {
    return sendProblem(request, reply, {
      status: 403,
      code: 'service_caller_required',
      title: 'Service caller required',
      detail: 'Only aggregator-dpg, acting for an aggregator org, may move a profile.',
    });
  }

  const body = request.body;
  const outcome = await moveCustodian(body);
  switch (outcome.kind) {
    case 'not_found':
      return sendProblem(request, reply, {
        status: 404,
        code: 'item_not_found',
        title: 'Item not found',
        detail: 'No profile with this key exists on this instance.',
      });
    case 'retired':
      return sendProblem(request, reply, {
        status: 409,
        code: 'item_retired',
        title: 'Item retired',
        detail: 'A retired profile cannot change custodian.',
      });
    case 'unknown_org':
      return sendProblem(request, reply, {
        status: 422,
        code: 'target_org_not_found',
        title: 'Target org not found',
        detail: 'to_org_id is not an aggregator org known to this instance.',
      });
    case 'unchanged':
      return reply.code(200).send({
        item_id: body.item_id,
        from_org_id: outcome.from_org_id,
        to_org_id: body.to_org_id,
        changed: false,
      });
    case 'moved':
      request.log.info(
        { item_id: body.item_id, from_org_id: outcome.from_org_id, to_org_id: outcome.to_org_id },
        'profile custodian moved',
      );
      await publishItemEvent(
        {
          item_network: body.item_network,
          item_domain: body.item_domain,
          item_type: body.item_type,
          item_id: body.item_id,
          op: 'upsert',
        },
        request.log,
      );
      return reply.code(200).send({
        item_id: body.item_id,
        from_org_id: outcome.from_org_id,
        to_org_id: outcome.to_org_id,
        changed: true,
      });
  }
}

export default move_custodian;
