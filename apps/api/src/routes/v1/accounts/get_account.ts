import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { AccountParams, AccountRead, GetAccountQuery, ProblemOrLegacyResponse, ProblemResponse, UserParams, UserRead } from '@dpg/schemas';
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
import { accountIdOf, routeVariant, type AccountRouteOptions } from './_route_variant';

type GetRequest = FastifyRequest<{ Params: AccountParams | UserParams; Querystring: GetAccountQuery }>;

/**
 * GET /api/v1/users/{user_id} — one account, ids and status only.
 *
 * The signed-in owner reads their own account with every profile. An org reads
 * an account it onboarded or holds a profile of, with the profiles in its
 * custody. Anything else is a 404, never a 403.
 */
export const get_account: FastifyPluginAsyncZod<AccountRouteOptions> = async (fastify, options) => {
  const variant = routeVariant(options, { current: 'getUser', legacy: 'getAccount' });
  fastify.route({
    method: 'GET',
    url: options.legacy === true ? '/:account_id' : '/:user_id',
    config: { rbac: { owner: true, capability: 'profiles.view' }, subject_scope_allowed: true },
    ...variant.route,
    schema: {
      ...variant.schema,
      summary: 'Read one account',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      params: options.legacy === true ? AccountParams : UserParams,
      querystring: GetAccountQuery,
      response: {
        // The older name keeps its response as it was.
        200: options.legacy === true ? AccountRead : UserRead,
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
  const account = await findAccountById(accountIdOf(request.params));
  const visible = account ? await access.canSee(account) : false;
  if (visible === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  if (!account || !visible) return sendRefusal(request, reply, ACCOUNT_NOT_FOUND);

  const summary = await readAccountSummary(account.id, access.scope);
  if (summary === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  if (caller.kind === 'owner' && caller.subject_identity_id !== undefined) {
    const child: AccountRead = { account_id: summary.account_id, held_items: summary.held_items };
    return reply.code(200).header('etag', etagFor(account.version)).send(child);
  }
  const body: UserRead = {
    ...summary,
    age_known: account.age !== null,
    is_minor: account.age !== null && isMinor(account.age),
    domains: account.domains ?? [],
    ...(request.query.include === 'consent' ? { consent: await latestAccountConsent(account.id) } : {}),
  };
  return reply.code(200).header('etag', etagFor(account.version)).send(body);
}
