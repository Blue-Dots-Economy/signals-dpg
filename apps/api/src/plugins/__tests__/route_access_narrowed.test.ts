import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';

vi.mock('@/config', () => ({
  authConfig: { service_narrowed_client_ids: ['qr-form'], qr_rate_limit_per_minute: 2 },
}));

const counter = vi.hoisted(() => ({ keys: [] as string[], count: 0 }));
vi.mock('@/utils/rate_window', () => ({
  incrWithinWindow: vi.fn(async (key: string) => {
    counter.keys.push(key);
    counter.count += 1;
    return counter.count;
  }),
}));

import { registerRouteAccess, type RouteAccess } from '../route_access.js';

const ORG = '11111111-1111-4111-8111-111111111111';

// Stands in for auth_middleware + acting_org: a narrowed client acting for ORG.
const asNarrowedCaller = async (request: FastifyRequest) => {
  Object.assign(request, {
    user: { id: 'usr_svc' },
    service_client_id: 'qr-form',
    acting_org: { org_id: ORG, org_type: 'aggregator', service_user_id: 'usr_svc' },
  });
};

const appWith = (rbac: RouteAccess) => {
  const app = Fastify();
  registerRouteAccess(app);
  app.register(async (child) => {
    child.get('/probe', { config: { rbac }, preHandler: asNarrowedCaller }, async () => ({ ok: true }));
  });
  return app;
};

beforeEach(() => {
  counter.keys = [];
  counter.count = 0;
});

describe('narrowed_service routes get the per-org rate limit', () => {
  it.each<RouteAccess>([
    { capability: 'profiles.onboard', narrowed_service: true },
    { owner: true, capability: 'profiles.view', narrowed_service: true },
  ])('counts and limits a narrowed caller on %o', async (rbac) => {
    const app = appWith(rbac);
    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await app.inject({ method: 'GET', url: '/probe' })).statusCode);
    }
    expect(codes).toEqual([200, 200, 429]);
    expect(counter.keys).toEqual([`qr:rl:${ORG}`, `qr:rl:${ORG}`, `qr:rl:${ORG}`]);
  });

  it('adds nothing to a route without narrowed_service', async () => {
    const app = appWith({ owner: true, capability: 'profiles.view' });
    for (let i = 0; i < 3; i += 1) {
      expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(200);
    }
    expect(counter.keys).toEqual([]);
  });
});
