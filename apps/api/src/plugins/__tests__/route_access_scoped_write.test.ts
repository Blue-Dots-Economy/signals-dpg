import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';

vi.mock('@/config', () => ({
  authConfig: { service_narrowed_client_ids: [], qr_rate_limit_per_minute: 2 },
}));
const gate = vi.hoisted(() => vi.fn());
vi.mock('@/services/authz/scoped_write_gate', () => ({ scoped_write_gate: gate }));

import { registerRouteAccess } from '../route_access.js';

// Stands in for auth_middleware: a child session on the guardian's account.
const asChildSession = async (request: FastifyRequest) => {
  Object.assign(request, { user: { id: 'usr_guardian' }, subject_scope: { identity_id: 'idn_child' } });
};

const appWith = (config: Record<string, unknown>) => {
  const app = Fastify();
  registerRouteAccess(app);
  app.register(async (child) => {
    child.post(
      '/probe',
      { config: { rbac: { access: 'signed_in' }, ...config }, preHandler: asChildSession },
      async () => ({ ok: true }),
    );
  });
  return app;
};

describe('route_access attaches the guardian OTP gate', () => {
  it('runs the gate after auth on a route open to a child session', async () => {
    gate.mockReset();
    gate.mockImplementation(async (request: FastifyRequest, reply) => {
      expect(request.subject_scope).toEqual({ identity_id: 'idn_child' });
      return reply.code(428).send({ error: 'GUARDIAN_OTP_REQUIRED' });
    });

    const res = await appWith({ subject_scope_allowed: true }).inject({ method: 'POST', url: '/probe' });

    expect(res.statusCode).toBe(428);
    expect(gate).toHaveBeenCalledOnce();
  });

  it('adds nothing to a route closed to a child session', async () => {
    gate.mockReset();

    const res = await appWith({}).inject({ method: 'POST', url: '/probe' });

    expect(res.statusCode).toBe(200);
    expect(gate).not.toHaveBeenCalled();
  });
});
