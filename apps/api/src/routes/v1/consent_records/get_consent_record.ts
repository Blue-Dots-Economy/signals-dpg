import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  ConsentRecord,
  ConsentRecordParams,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
  ProblemResponse,
} from '@dpg/schemas';
import { resolveCaller } from '@/services/authz/caller';
import { getConsentRecord } from '@/services/consent/read_consent_records';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler } from '../accounts/_account_access';

type GetRequest = FastifyRequest<{ Params: ConsentRecordParams }>;

/**
 * GET /api/v1/consent-records/{consent_record_id} (C3, signals-dpg#1061): one
 * row. A record is never changed, so its ETag never changes; `is_current` is
 * computed on read.
 */
export const get_consent_record: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'GET',
    url: '/:consent_record_id',
    config: { rbac: { owner: true, capability: 'profiles.view' }, subject_scope_allowed: true },
    schema: {
      operationId: 'getConsentRecord',
      tags: ['consent'],
      summary: 'Read one consent record',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      params: ConsentRecordParams,
      response: {
        200: ConsentRecord,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        428: PreconditionRequiredResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: getHandler,
  });
};

async function getHandler(request: GetRequest, reply: FastifyReply) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendProblem(request, reply, 400, 'MISSING_ACTING_ORG', 'x-acting-org-id is required for a service caller.');
  }
  const found = await getConsentRecord(caller, request.params.consent_record_id, request.log);
  if (!found.ok) return sendProblem(request, reply, found.status, found.error, found.message);
  return reply.code(200).header('etag', `"${found.record.consent_record_id}"`).send(found.record);
}
