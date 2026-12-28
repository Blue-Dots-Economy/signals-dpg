import type { FastifyPluginAsync } from 'fastify';
import type { AccountRouteOptions } from './_route_variant';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { acting_org_preHandler_optional } from '@/middleware/acting_org_optional';
import { create_account } from './create_account';
import { search_accounts } from './search_accounts';
import { get_account } from './get_account';
import { update_account } from './update_account';

/**
 * The users resource (#1060), at `/users` and, with `legacy`, at the deprecated
 * `/accounts` (#1175). One set of routes for every caller: the
 * signed-in owner (cookie), a forwarded coordinator, the QR form's narrowed
 * client and other service callers acting for an org.
 *
 * Plugin-level `preHandler` hooks run before the route-level chain, so
 * `request.user` is set before the acting-org check reads it, and
 * `request.acting_org` before the handler resolves the caller. The org is
 * optional here because the owner routes are also called with no org.
 */
const accounts_routes: FastifyPluginAsync<AccountRouteOptions> = async (fastify, options) => {
  fastify.addHook('preHandler', auth_middleware_if_enabled);
  fastify.addHook('preHandler', acting_org_preHandler_optional);

  // PATCH takes JSON Merge Patch (RFC 7396); its body is plain JSON.
  fastify.addContentTypeParser(
    'application/merge-patch+json',
    { parseAs: 'string' },
    fastify.getDefaultJsonParser('error', 'error'),
  );

  const variant: AccountRouteOptions = { legacy: options.legacy === true };
  fastify.register(create_account, variant);
  fastify.register(search_accounts, variant);
  fastify.register(get_account, variant);
  fastify.register(update_account, variant);
};

export default accounts_routes;
