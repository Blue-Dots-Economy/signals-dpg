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
const readItem = vi.hoisted(() => vi.fn(async (_id: string): Promise<Record<string, string> | null> => null));
vi.mock('@/services/items/item_list_query', () => ({ readItemById: (id: string) => readItem(id) }));
vi.mock('@/utils/publish_item_event', () => ({ publishItemEvent: vi.fn(async () => undefined) }));
// The authenticated service principal (token client id, or the verified key
// owner's service org slug); the test header stands in for it.
vi.mock('@/utils/service_principal', () => ({
  resolveServicePrincipal: vi.fn(async (req: FastifyRequest) => {
    const p = req.headers['x-test-principal'];
    return typeof p === 'string' ? p : null;
  }),
}));
const allowlist = vi.hoisted(() => ({ ids: ['aggregator-dpg'] }));
vi.mock('@/config', () => ({
  authConfig: {
    get custodian_move_client_ids() {
      return allowlist.ids;
    },
  },
  apiConfig: { served_domains: [{ network: 'blue_dot', domain: 'seeker' }] },
}));

const { moveCustodian } = await import('@/services/items/move_custodian');
const { publishItemEvent } = await import('@/utils/publish_item_event');
const { move_custodian } = await import('../move_custodian.js');

const ITEM_ID = '0b4396c3-1dd2-4fb8-ad20-28364249871a';
const KEY = { item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0', item_id: ITEM_ID };
const TO = '0b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a0b';
const COORDINATOR = '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8c01';
const BODY = { org_id: TO, coordinator_id: COORDINATOR };
const STORED = { ...KEY, created_at_key: '' };

async function buildApp() {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(move_custodian);
  return app;
}

const SERVICE = { 'x-api-key': 'k', 'x-test-org-type': 'aggregator', 'x-test-principal': 'aggregator-dpg' };

const post = async (headers: Record<string, string>, payload: Record<string, string> = BODY, itemId = ITEM_ID) =>
  (await buildApp()).inject({ method: 'POST', url: `/${itemId}/custodian`, headers, payload });

describe('POST /items/{item_id}/custodian', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    allowlist.ids = ['aggregator-dpg'];
    readItem.mockResolvedValue(STORED);
  });

  it('403s a signed-in person (no service credential) even when acting for an aggregator', async () => {
    const res = await post({ 'x-test-org-type': 'aggregator' });
    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 403, code: 'service_caller_required' });
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('403s any other service key (a participant or the voice bot), even acting for an aggregator', async () => {
    const res = await post({ 'x-api-key': 'k', 'x-test-org-type': 'aggregator', 'x-test-principal': 'raya-voice-bot' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'service_caller_required', error: 'SERVICE_CALLER_REQUIRED' });
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('403s an x-api-key header with no verified principal behind it', async () => {
    const res = await post({ 'x-api-key': 'k', 'x-test-org-type': 'aggregator' });
    expect(res.statusCode).toBe(403);
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('refuses every caller when the allowlist is empty (fail closed)', async () => {
    allowlist.ids = [];
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(403);
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('404s a profile in a network/domain this instance does not serve, without moving', async () => {
    readItem.mockResolvedValue({ ...STORED, item_domain: 'provider' });
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'item_not_found', error: 'ITEM_NOT_FOUND' });
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('404s an item id with no profile, without moving', async () => {
    readItem.mockResolvedValue(null);
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'item_not_found', error: 'ITEM_NOT_FOUND' });
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('answers a validation error as 400 problem details', async () => {
    const res = await post(SERVICE, BODY, 'not-a-uuid');
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 400, code: 'invalid_request', error: 'INVALID_REQUEST' });
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('answers 400 when the body names no coordinator', async () => {
    const res = await post(SERVICE, { org_id: TO });
    expect(res.statusCode).toBe(400);
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it('answers an unexpected failure as 500 problem details without the cause', async () => {
    vi.mocked(moveCustodian).mockRejectedValue(new Error('connection reset by db-7'));
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(500);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 500, code: 'internal_error', error: 'INTERNAL_ERROR' });
    expect(res.body).not.toContain('db-7');
  });

  it('403s a service acting for a network_service org', async () => {
    const res = await post({ 'x-api-key': 'k', 'x-test-org-type': 'network_service' });
    expect(res.statusCode).toBe(403);
    expect(moveCustodian).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'not_found' }, 404, 'item_not_found'],
    [{ kind: 'retired' }, 409, 'item_retired'],
  ] as const)('maps %o to %i problem details', async (outcome, status, code) => {
    vi.mocked(moveCustodian).mockResolvedValue(outcome);
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({
      status,
      code,
      type: expect.stringContaining(code),
      error: code.toUpperCase(),
      message: expect.any(String),
    });
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('answers 200 changed:false without an event when the profile is already with the target', async () => {
    vi.mocked(moveCustodian).mockResolvedValue({ kind: 'unchanged', from_org_id: TO });
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ item_id: ITEM_ID, from_org_id: TO, to_org_id: TO, changed: false });
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('answers 200 changed:true and publishes an item upsert after a move', async () => {
    vi.mocked(moveCustodian).mockResolvedValue({ kind: 'moved', from_org_id: 'org_a', to_org_id: TO });
    const res = await post(SERVICE);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ item_id: ITEM_ID, from_org_id: 'org_a', to_org_id: TO, changed: true });
    expect(moveCustodian).toHaveBeenCalledWith({ ...KEY, to_org_id: TO, to_coordinator_id: COORDINATOR }, 'service:aggregator-dpg');
    expect(publishItemEvent).toHaveBeenCalledWith(
      { item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0', item_id: ITEM_ID, op: 'upsert' },
      expect.anything(),
    );
  });
});
