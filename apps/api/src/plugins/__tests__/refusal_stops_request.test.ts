/**
 * A refusal ends the request: no later hook and no handler runs, and the
 * answer is the refusal's own. On the real read routes open to voice callers,
 * whose onSend finishes later than the send. Auth is replaced; the acting-org
 * hook, the route hooks and the onSend are the real ones.
 */
import Fastify, { type FastifyReply, type FastifyRequest, type InjectOptions } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { describe, expect, it, vi } from 'vitest';

// No org and no membership is ever found.
vi.mock('@api/db/postgres/drizzle_config', () => {
  const query = { from: () => query, where: () => query, limit: async () => [] };
  return { db: { select: () => query } };
});
vi.mock('@api/db/secondary/redis', () => ({ redis: { status: 'ready' } }));
vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware_if_enabled: async (request: FastifyRequest) => {
    const service = request.headers['x-test-caller'] === 'service';
    Object.assign(request, { user: { id: 'usr_1' }, ...(service && { api_key_user_id: 'usr_1' }) });
  },
}));

const { registerRouteAccess } = await import('@/plugins/route_access');
const { acting_org_preHandler } = await import('@/middleware/acting_org');
const { acting_org_preHandler_optional } = await import('@/middleware/acting_org_optional');
const { participant_read } = await import('@/routes/v1/admin/participant_read');
const { fetch_actions } = await import('@/routes/v1/action/fetch_actions');

const LOOKUP = '/admin/participant?phone_number=%2B919876543210';
const LOOKUP_WITH_ACTIONS = `${LOOKUP}&include_actions=true`;
const LIST = '/action/fetch?acting_as_user_id=11111111-1111-4111-8111-111111111111';
const SERVICE = { 'x-test-caller': 'service' };
const UNKNOWN_ORG = { ...SERVICE, 'x-acting-org-id': 'org_unknown' };

const slowOnSend = async (_request: FastifyRequest, _reply: FastifyReply, payload: unknown) => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  return payload;
};

async function send(call: InjectOptions) {
  const laterHook = vi.fn(async () => {});
  const handler = vi.fn(async () => ({ handled: true }));
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerRouteAccess(app);
  app.addHook('onRoute', (route) => {
    route.handler = handler;
    route.preHandler = [route.preHandler ?? [], laterHook].flat();
    // The real onSend, held back so that the order never depends on how fast it is.
    route.onSend = [slowOnSend, route.onSend ?? []].flat();
    route.schema = { ...route.schema, response: undefined };
  });
  await app.register(
    async (scope) => {
      const { auth_middleware_if_enabled } = await import('@api/plugins/auth/auth_middleware');
      scope.addHook('preHandler', auth_middleware_if_enabled);
      scope.addHook('preHandler', acting_org_preHandler);
      await scope.register(participant_read);
    },
    { prefix: '/admin' },
  );
  await app.register(
    async (scope) => {
      const { auth_middleware_if_enabled } = await import('@api/plugins/auth/auth_middleware');
      scope.addHook('preHandler', auth_middleware_if_enabled);
      scope.addHook('preHandler', acting_org_preHandler_optional);
      await scope.register(fetch_actions);
    },
    { prefix: '/action' },
  );
  const res = await app.inject(call);
  // Anything still running after the answer gets its chance to be seen.
  await new Promise((resolve) => setTimeout(resolve, 40));
  await app.close();
  return { res, laterHook, handler };
}

describe('a refused read', () => {
  it.each([
    ['GET /admin/participant without an org', { url: LOOKUP, headers: SERVICE }, 400, 'MISSING_ACTING_ORG'],
    ['GET /admin/participant with an unknown org', { url: LOOKUP, headers: UNKNOWN_ORG }, 404, 'ACTING_ORG_NOT_FOUND'],
    ['GET /admin/participant with requests, from a browser session', { url: LOOKUP_WITH_ACTIONS }, 400, 'MISSING_ACTING_ORG'],
    ['GET /action/fetch with an unknown org', { url: LIST, headers: UNKNOWN_ORG }, 404, 'ACTING_ORG_NOT_FOUND'],
    ['GET /action/fetch from a browser session', { url: LIST }, 403, 'SERVICE_CALLER_REQUIRED'],
  ])('%s stops there', async (_name, call, status, error) => {
    const { res, laterHook, handler } = await send({ method: 'GET', ...call });
    expect(laterHook).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ error });
  });
});
