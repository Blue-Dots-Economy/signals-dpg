import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

vi.mock('@api/plugins/auth/auth_middleware', () => ({ auth_middleware_if_enabled: vi.fn(async () => undefined) }));
vi.mock('@/middleware/acting_org', () => ({
  acting_org_preHandler: vi.fn(async (req: FastifyRequest) => {
    const orgType = req.headers['x-test-org-type'];
    if (typeof orgType === 'string') {
      Object.assign(req, { acting_org: { org_id: 'org_a', org_type: orgType, service_user_id: 'svc' } });
    }
  }),
}));
vi.mock('@/services/items/move_custodian', () => ({ moveCustodian: vi.fn() }));
vi.mock('@/utils/publish_item_event', () => ({ publishItemEvent: vi.fn(async () => undefined) }));

const { moveCustodian } = await import('@/services/items/move_custodian');
const { publishItemEvent } = await import('@/utils/publish_item_event');
const { move_custodian } = await import('../move_custodian.js');

const ITEM_ID = '0b4396c3-1dd2-4fb8-ad20-28364249871a';
const BODY = {
  item_network: 'blue_dot',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  item_id: ITEM_ID,
  to_org_id: 'org_b',
};

async function buildApp() {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(move_custodian);
  return app;
}

const SERVICE = { 'x-api-key': 'k', 'x-test-org-type': 'aggregator' };

const post = async (headers: Record<string, string>) =>
  (await buildApp()).inject({ method: 'POST', url: '/custodian', headers, payload: BODY });

describe('POST /item/custodian', () => {
  beforeEach(() => vi.clearAllMocks());

  it('403s a signed-in person (no service credential) even when acting for an aggregator', async () => {
    const res = await post({ 'x-test-org-type': 'aggregator' });
    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 403, code: 'service_caller_required' });
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('403s a service acting for a network_service org', async () => {
    const res = await post({ 'x-api-key': 'k', 'x-test-org-type': 'network_service' });
    expect(res.statusCode).toBe(403);
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'not_found' }, 404, 'item_not_found'],
    [{ kind: 'retired' }, 409, 'item_retired'],
    [{ kind: 'unknown_org' }, 422, 'target_org_not_found'],
  ] as const)('maps %o to %i problem details', async (outcome, status, code) => {
    vi.mocked(moveCustodian).mockResolvedValue(outcome);
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ status, code, type: expect.stringContaining(code) });
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('answers 200 changed:false without an event when the profile is already with the target', async () => {
    vi.mocked(moveCustodian).mockResolvedValue({ kind: 'unchanged', from_org_id: 'org_b' });
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ item_id: ITEM_ID, from_org_id: 'org_b', to_org_id: 'org_b', changed: false });
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('answers 200 changed:true and publishes an item upsert after a move', async () => {
    vi.mocked(moveCustodian).mockResolvedValue({ kind: 'moved', from_org_id: 'org_a', to_org_id: 'org_b' });
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ item_id: ITEM_ID, from_org_id: 'org_a', to_org_id: 'org_b', changed: true });
    expect(publishItemEvent).toHaveBeenCalledWith(
      { item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0', item_id: ITEM_ID, op: 'upsert' },
      expect.anything(),
    );
  });
});
