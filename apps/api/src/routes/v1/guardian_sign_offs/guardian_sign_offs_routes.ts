import type { FastifyPluginAsync } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { create_guardian_sign_off } from './create_guardian_sign_off';

/** `/api/v1/guardian-sign-offs` (signals-dpg#1061): a guardian signs off a minor's profile. */
const guardian_sign_offs_routes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', auth_middleware_if_enabled);
  fastify.register(create_guardian_sign_off);
};

export default guardian_sign_offs_routes;
