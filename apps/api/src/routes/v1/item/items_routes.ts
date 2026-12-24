import type { FastifyPluginAsync } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { acting_org_preHandler_optional } from '@/middleware/acting_org_optional';
import { get_item } from './get_item';
import { list_items } from './list_items';
import { post_items } from './post_items';

/**
 * `/api/v1/items` (signals-dpg#1060): one set of item routes for the signed-in
 * owner and for an org acting for the person. Auth and acting-org run at plugin
 * level, as in `action_routes.ts`: plugin-level `preHandler` hooks run before
 * the route-level chain, so `request.user` and `request.acting_org` are set
 * before any handler reads the caller.
 */
const items_routes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', auth_middleware_if_enabled);
  fastify.addHook('preHandler', acting_org_preHandler_optional);
  fastify.register(post_items);
  fastify.register(list_items);
  fastify.register(get_item);
};

export default items_routes;
