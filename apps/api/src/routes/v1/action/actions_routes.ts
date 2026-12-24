import type { FastifyPluginAsync } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { acting_org_preHandler_optional } from '@/middleware/acting_org_optional';
import { create_actions } from './create_actions';
import { change_action_status } from './change_action_status';

/**
 * `/api/v1/actions` (signals-dpg#1060): one set of action routes for the
 * signed-in owner and for an org acting for the person. Auth and acting-org run
 * at plugin level, as in `action_routes.ts`, so `request.user` and
 * `request.acting_org` are set before any handler reads the caller.
 */
const actions_routes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', auth_middleware_if_enabled);
  fastify.addHook('preHandler', acting_org_preHandler_optional);

  fastify.register(create_actions);
  fastify.register(change_action_status);
};

export default actions_routes;
