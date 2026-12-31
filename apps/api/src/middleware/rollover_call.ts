/**
 * Calls kept in their old shape for voice bots until the rollover ends
 * (signals-dpg#1266). Only a service may make one; each is marked deprecated
 * and logged, so the callers still using them can be found.
 */
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { callerChannel } from '@/services/authz/caller_channel';
import { deprecatedRoute, STANDARD_ROUTES_DEPRECATED_AT, STANDARD_ROUTES_SUNSET_AT } from '@/utils/deprecation';
import { sendProblem } from '@/utils/problem';
import { resolveServicePrincipal } from '@/utils/service_principal';

/**
 * The gate for a route, or a shape of a route, kept for old calls. Goes in the
 * route's `preHandler`, after auth and acting org. `when` picks the old calls
 * (default: all); any other call passes untouched.
 */
export function rolloverCall(input: {
  successor: string;
  when?: (request: FastifyRequest) => boolean;
}): preHandlerAsyncHookHandler[] {
  const markDeprecated = deprecatedRoute({
    deprecatedAt: STANDARD_ROUTES_DEPRECATED_AT,
    sunsetAt: STANDARD_ROUTES_SUNSET_AT,
    successor: input.successor,
  });
  return [
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (input.when && !input.when(request)) return;
      if (callerChannel(request) !== 'service') {
        return sendProblem(
          request,
          reply,
          403,
          'SERVICE_CALLER_REQUIRED',
          `This deprecated call is for service callers; use ${input.successor}.`,
        );
      }
      await markDeprecated(request, reply);
      const principal = await resolveServicePrincipal(request).catch(() => null);
      request.log.info({ principal, method: request.method, route: request.routeOptions.url }, 'rollover_call');
    },
  ];
}

/**
 * Logs a call that sent an aggregator's old organisation id. Does not wait for
 * the principal lookup, and a failed lookup never fails the request.
 */
export function logOldOrgId(request: FastifyRequest): void {
  const fields = { route: request.routeOptions?.url, old_org_id: request.acting_org?.old_org?.id };
  void resolveServicePrincipal(request)
    .catch(() => null)
    .then((principal) => request.log.info({ principal, ...fields }, 'rollover_old_org_id'));
}
