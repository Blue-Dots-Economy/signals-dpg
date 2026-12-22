import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { sendProblem } from '@/utils/problem';

/**
 * The ledger is insert-only (spec §2h): a record is never changed or removed,
 * so PATCH, PUT and DELETE answer `405 method_not_allowed` with `Allow`, not
 * the default 404. Hidden from the OpenAPI document: they are not operations.
 */
export const consent_records_method_not_allowed: FastifyPluginAsync = async (fastify) => {
  const refuse = (allow: string) => async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('allow', allow);
    return sendProblem(request, reply, 405, 'METHOD_NOT_ALLOWED', 'Consent records are never changed or deleted; record a new one.');
  };
  for (const [url, allow] of [
    ['', 'GET, POST'],
    ['/:consent_record_id', 'GET'],
  ] as const) {
    fastify.route({
      method: ['PATCH', 'PUT', 'DELETE'],
      url,
      config: { rbac: { access: 'signed_in' } },
      schema: { hide: true },
      handler: refuse(allow),
    });
  }
};
