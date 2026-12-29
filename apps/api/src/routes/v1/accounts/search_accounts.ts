import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ProblemOrLegacyResponse, ProblemResponse, SearchAccountsBody, SearchAccountsResponse } from '@dpg/schemas';
import { findAccountByEmail, findAccountByPhone } from '@/services/accounts/account_store';
import { readAccountSummary } from '@/services/accounts/account_summary';
import { resolveCaller } from '@/services/authz/caller';
import { parseKnownPhone } from '@/services/phone';
import {
  accountsErrorHandler,
  accountAccess,
  PERMISSIONS_UNAVAILABLE,
  isRefusal,
  requireOrgCaller,
  sendRefusal,
} from './_account_access';
import { routeVariant, type AccountRouteOptions } from './_route_variant';

type SearchRequest = FastifyRequest<{ Body: SearchAccountsBody }>;

/**
 * POST /api/v1/users/search — the account for one phone or email, if any.
 *
 * The contact travels in the body, never the URL. The account id is returned
 * whenever the account exists (find-or-create discloses it anyway); its held
 * profiles are only those in the caller's custody, ids and status only.
 */
export const search_accounts: FastifyPluginAsyncZod<AccountRouteOptions> = async (fastify, options) => {
  const variant = routeVariant(options, { current: 'searchUsers', legacy: 'searchAccounts' });
  fastify.route({
    method: 'POST',
    url: '/search',
    config: { rbac: { capability: 'profiles.view', narrowed_service: true } },
    ...variant.route,
    schema: {
      ...variant.schema,
      summary: 'Look up the account for a phone or email',
      security: [{ apiKeyAuth: [] }],
      body: SearchAccountsBody,
      response: {
        200: SearchAccountsResponse,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        422: ProblemResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: searchAccountsHandler,
  });
};

async function searchAccountsHandler(request: SearchRequest, reply: FastifyReply) {
  const org = requireOrgCaller(resolveCaller(request));
  if (isRefusal(org)) return sendRefusal(request, reply, org);
  const { phone_number, email, network, domain } = request.body;

  if ((phone_number === undefined) === (email === undefined)) {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'ONE_IDENTIFIER_REQUIRED',
      message: 'send exactly one of phone_number or email',
    });
  }
  let account;
  if (phone_number === undefined) {
    account = await findAccountByEmail(email?.trim().toLowerCase() ?? '');
  } else {
    const phone = parseKnownPhone(phone_number);
    if (!phone.ok) {
      return sendRefusal(request, reply, { status: 422, error: 'INVALID_PHONE', message: phone.error.message });
    }
    account = await findAccountByPhone(phone.value);
  }
  if (!account) return reply.code(200).send({ data: [] });

  const summary = await readAccountSummary(account.id, { ...accountAccess(org, request.log).scope, network, domain });
  if (summary === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  return reply.code(200).send({ data: [summary] });
}
