import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { MoveCustodianBody, MoveCustodianResponse, ProblemOrLegacyResponse, ProblemResponse } from '@dpg/schemas';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { authConfig } from '@/config';
import { acting_org_preHandler } from '@/middleware/acting_org';
import { moveCustodian } from '@/services/items/move_custodian';
import { publishItemEvent } from '@/utils/publish_item_event';
import { isServedDomainBinding } from '@/utils/served_domain_guard';
import { resolveServicePrincipal } from '@/utils/service_principal';
import { sendProblem } from '@/utils/problem';

type MoveCustodianRequest = FastifyRequest<{ Body: MoveCustodianBody }>;

/**
 * POST /api/v1/item/custodian: hands one profile to another custodian org.
 *
 * Only the service principals in `CUSTODIAN_MOVE_CLIENT_IDS` (aggregator-dpg)
 * may call it, acting for an aggregator org. aggregator-dpg decides which org
 * may receive the profile (it owns the org tree), so the acting org need not be
 * the current custodian. Moving to the current custodian is a no-op that
 * answers 200 with `changed: false`, so a retry is safe.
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
      // 401 and 503 come only from the auth middleware, as application/json
      // { code, error, message }; they are described by the security schemes.
      response: {
        200: MoveCustodianResponse,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemOrLegacyResponse,
        409: ProblemOrLegacyResponse,
        422: ProblemResponse,
        500: ProblemOrLegacyResponse,
      },
    },
    errorHandler: moveCustodianErrorHandler,
    handler: moveCustodianHandler,
  });
};

/** This route's body-validation and unexpected errors, as problem details. */
function moveCustodianErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  if (error.validation) {
    return sendProblem(request, reply, 400, 'INVALID_REQUEST', error.message);
  }
  request.log.error({ err: error }, 'custodian move failed');
  return sendProblem(request, reply, 500, 'INTERNAL_ERROR', 'The custodian move could not be completed.');
}

async function moveCustodianHandler(request: MoveCustodianRequest, reply: FastifyReply) {
  const principal = await resolveServicePrincipal(request);
  const acting = request.acting_org;
  if (
    principal === null ||
    !authConfig.custodian_move_client_ids.includes(principal) ||
    acting?.org_type !== 'aggregator'
  ) {
    return sendProblem(
      request,
      reply,
      403,
      'SERVICE_CALLER_REQUIRED',
      'Only aggregator-dpg, acting for an aggregator org, may move a profile.',
    );
  }

  const body = request.body;
  if (!isServedDomainBinding(body.item_network, body.item_domain)) {
    return sendProblem(request, reply, 404, 'ITEM_NOT_FOUND', 'No profile with this key exists on this instance.');
  }

  const outcome = await moveCustodian(body, `service:${principal}`);
  switch (outcome.kind) {
    case 'not_found':
      return sendProblem(request, reply, 404, 'ITEM_NOT_FOUND', 'No profile with this key exists on this instance.');
    case 'retired':
      return sendProblem(request, reply, 409, 'ITEM_RETIRED', 'A retired profile cannot change custodian.');
    case 'unknown_org':
      return sendProblem(
        request,
        reply,
        422,
        'TARGET_ORG_NOT_FOUND',
        'to_org_id is not an aggregator org known to this instance.',
      );
    case 'unchanged':
      return reply.code(200).send({
        item_id: body.item_id,
        from_org_id: outcome.from_org_id,
        to_org_id: body.to_org_id,
        changed: false,
      });
    case 'moved':
      request.log.info(
        {
          actor: principal,
          acting_org_id: acting.org_id,
          item_network: body.item_network,
          item_domain: body.item_domain,
          item_id: body.item_id,
          from_org_id: outcome.from_org_id,
          to_org_id: outcome.to_org_id,
        },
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
