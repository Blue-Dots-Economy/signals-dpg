import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { AccountParams, AccountRead, GetAccountQuery, ProblemOrLegacyResponse, ProblemResponse } from '@dpg/schemas';
import { findAccountById } from '@/services/accounts/account_store';
import { readAccountSummary } from '@/services/accounts/account_summary';
import { latestAccountConsent } from '@/services/consent/latest_consent';
import { isMinor } from '@/services/minor';
import { resolveCaller } from '@/services/authz/caller';
import {
  ACCOUNT_NOT_FOUND,
  accountsErrorHandler,
  accountAccess,
  PERMISSIONS_UNAVAILABLE,
  etagFor,
  sendRefusal,
} from './_account_access';

type GetRequest = FastifyRequest<{ Params: AccountParams; Querystring: GetAccountQuery }>;

/**
 * GET /api/v1/accounts/{account_id} — one account, ids and status only.
 *
 * The signed-in owner reads their own account with every profile. An org reads
 * an account it onboarded or holds a profile of, with the profiles in its
 * custody. Anything else is a 404, never a 403.
 */
export const get_account: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'GET',
    url: '/:account_id',
    config: { rbac: { owner: true, capability: 'profiles.view' }, subject_scope_allowed: true },
    schema: {
      operationId: 'getAccount',
      tags: ['accounts'],
      summary: 'Read one account',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      params: AccountParams,
      querystring: GetAccountQuery,
      response: {
        200: AccountRead,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: getAccountHandler,
  });
};

async function getAccountHandler(request: GetRequest, reply: FastifyReply) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
  }
  const access = accountAccess(caller, request.log);
  const account = await findAccountById(request.params.account_id);
  const visible = account ? await access.canSee(account) : false;
  if (visible === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  if (!account || !visible) return sendRefusal(request, reply, ACCOUNT_NOT_FOUND);

  const summary = await readAccountSummary(account.id, access.scope);
  if (summary === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  if (caller.kind === 'owner' && caller.subject_identity_id !== undefined) {
    const child: AccountRead = { account_id: summary.account_id, held_items: summary.held_items };
    return reply.code(200).header('etag', etagFor(account.version)).send(child);
  }
  const body: AccountRead = {
    ...summary,
    age_known: account.age !== null,
    is_minor: account.age !== null && isMinor(account.age),
    ...(request.query.include === 'consent' ? { consent: await latestAccountConsent(account.id) } : {}),
  };
  return reply.code(200).header('etag', etagFor(account.version)).send(body);
}
