import type { FastifyPluginAsync } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { acting_org_preHandler_optional } from '@/middleware/acting_org_optional';
import { create_consent_records } from './create_consent_records';

/**
 * `/api/v1/consent-records` (signals-dpg#1061): the consent ledger for the
 * signed-in owner and for an org acting for the person. Auth and acting-org run
 * at plugin level so the caller is known before any handler.
 */
const consent_records_routes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', auth_middleware_if_enabled);
  fastify.addHook('preHandler', acting_org_preHandler_optional);

  fastify.register(create_consent_records);
};

export default consent_records_routes;
