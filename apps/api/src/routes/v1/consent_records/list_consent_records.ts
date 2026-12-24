import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  ConsentRecordList,
  ListConsentRecordsQuery,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
  ProblemResponse,
} from '@dpg/schemas';
import { resolveCaller } from '@/services/authz/caller';
import { listConsentRecords } from '@/services/consent/read_consent_records';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler } from '../accounts/_account_access';

type ListRequest = FastifyRequest<{ Querystring: ListConsentRecordsQuery }>;

/**
 * GET /api/v1/consent-records (C2, signals-dpg#1061): the consent rows the
 * caller may see for one account, newest first. `latest=true` gives the
 * effective state: one row per key.
 */
export const list_consent_records: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'GET',
    url: '',
    config: { rbac: { owner: true, capability: 'profiles.view' }, subject_scope_allowed: true },
    schema: {
      operationId: 'listConsentRecords',
      tags: ['consent'],
      summary: 'List consent records, or the latest per key',
      description:
        'A signed-in person reads their own account; an org caller names `account_id` and sees the account consent ' +
        'of an account it reaches and the profile rows of profiles in its custody. Newest first, paged by `cursor`.',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      querystring: ListConsentRecordsQuery,
      response: {
        200: ConsentRecordList,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        428: PreconditionRequiredResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: listHandler,
  });
};

async function listHandler(request: ListRequest, reply: FastifyReply) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendProblem(request, reply, 400, 'MISSING_ACTING_ORG', 'x-acting-org-id is required for a service caller.');
  }
  const page = await listConsentRecords(caller, request.query, request.log);
  if (!page.ok) return sendProblem(request, reply, page.status, page.error, page.message);
  const { ok: _ok, ...body } = page;
  return reply.code(200).send(body);
}
