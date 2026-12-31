import type { FastifyPluginAsync } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { acting_org_preHandler_optional } from '@/middleware/acting_org_optional';
import { item_lifecycle } from './lifecycle';

/**
 * `/api/v1/item`: the old item calls kept for voice bots until the rollover
 * ends (signals-dpg#1266). Everyone else uses `/api/v1/items`. Auth and
 * acting-org run at plugin level, as in `items_routes.ts`.
 */
const legacy_item_routes: FastifyPluginAsync = (fastify) => {
  fastify.addHook('preHandler', auth_middleware_if_enabled);
  fastify.addHook('preHandler', acting_org_preHandler_optional);
  fastify.register(item_lifecycle);
  // Plugins return a promise; nothing here awaits (routes register synchronously).
  return Promise.resolve();
};

export default legacy_item_routes;
