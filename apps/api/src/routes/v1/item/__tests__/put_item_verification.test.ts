import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

vi.mock('@/services/verification/attach', () => ({ attachVerification: vi.fn() }));
vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/services/idempotency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/idempotency')>()),
  findStoredResponse: vi.fn(async () => ({ kind: 'none' })),
}));
vi.mock('@/utils/item_fetch_cache_invalidate', () => ({ invalidateItemFetchCache: vi.fn(async () => undefined) }));

const { attachVerification } = await import('@/services/verification/attach');
const { invalidateItemFetchCache } = await import('@/utils/item_fetch_cache_invalidate');
const { put_item_verification } = await import('../put_item_verification.js');

const ITEM_ID = '0b4396c3-1dd2-4fb8-ad20-28364249871a';
const URL = `/${ITEM_ID}/verification`;
const SUCCESS = {
  record_id: 'urn:uuid:5f0c2b1e-8a4d-4c1b-9d7e-2a3b4c5d6e7f',
  item_id: ITEM_ID,
  status: 'verified' as const,
  verified_at: '2026-12-09T10:00:00.000Z',
  verified_by: 'org-1',
  superseded_record_id: null,
  signed: true,
  verified_fields: ['name'],
  version: 2,
};

async function buildApp(orgType: 'aggregator' | 'network_service' | null = 'aggregator') {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { service_client_id: 'aggregator-dpg' });
    if (orgType) Object.assign(req, { acting_org: { org_id: 'org-1', org_type: orgType, service_user_id: 'svc' } });
  });
  await app.register(put_item_verification);
  return app;
}

const body = (overrides: Record<string, unknown> = {}) => ({
  source: 'individual',
  signed_record: { id: 'x' },
  ...overrides,
});

describe('PUT /items/{item_id}/verification', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses a caller not acting for an aggregator with a problem', async () => {
    const app = await buildApp('network_service');
    const res = await app.inject({ method: 'PUT', url: URL, payload: body() });
    expect(res.statusCode).toBe(403);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ code: 'acting_org_type_not_allowed', error: 'ACTING_ORG_TYPE_NOT_ALLOWED' });
    expect(attachVerification).not.toHaveBeenCalled();
  });

  it('400s on an item id that is not a uuid, and when upload_id does not match the source', async () => {
    const app = await buildApp();
    const badId = await app.inject({ method: 'PUT', url: '/not-a-uuid/verification', payload: body() });
    const bulkWithout = await app.inject({ method: 'PUT', url: URL, payload: body({ source: 'bulk_upload' }) });
    expect(badId.statusCode).toBe(400);
    expect(bulkWithout.statusCode).toBe(400);
    expect(attachVerification).not.toHaveBeenCalled();
  });

  it('201s with a Location on the first save, takes the item id from the path and sweeps the fetch cache', async () => {
    vi.mocked(attachVerification).mockResolvedValue({ ok: true, created: true, changed: true, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: URL, payload: body({ source: 'bulk_upload', upload_id: 'u1' }) });
    expect(res.statusCode).toBe(201);
    expect(res.headers.location).toBe(`/api/v1/items/${ITEM_ID}/verification`);
    expect(res.json()).toEqual(SUCCESS);
    expect(attachVerification).toHaveBeenCalledWith(
      expect.objectContaining({ verifiedBy: 'org-1', itemId: ITEM_ID, source: 'bulk_upload', uploadId: 'u1' }),
    );
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('blue_dot', 'seeker');
  });

  it('records the named coordinator as the verifier', async () => {
    vi.mocked(attachVerification).mockResolvedValue({ ok: true, created: true, changed: true, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
    const app = await buildApp();
    const coordinator = '3d5c2f7a-6f0e-4b55-9a51-0f6f0a2f9c11';
    await app.inject({ method: 'PUT', url: URL, payload: body(), headers: { 'x-acting-coordinator-id': coordinator } });
    expect(attachVerification).toHaveBeenCalledWith(expect.objectContaining({ verifiedBy: coordinator }));
  });

  it('200s on a later save that changes the row, sweeps the fetch cache and passes the ticks and revokes', async () => {
    vi.mocked(attachVerification).mockResolvedValue({ ok: true, created: false, changed: true, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
    const app = await buildApp();
    const payload = { source: 'individual', verify: { name: 'h1' }, revoke: ['gender'] };
    const res = await app.inject({ method: 'PUT', url: URL, payload });
    expect(res.statusCode).toBe(200);
    expect(res.headers.location).toBeUndefined();
    expect(attachVerification).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: ITEM_ID, verify: { name: 'h1' }, revoke: ['gender'], signedRecord: null }),
    );
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('blue_dot', 'seeker');
  });

  it('200s when the same record is sent again, without sweeping', async () => {
    vi.mocked(attachVerification).mockResolvedValue({ ok: true, created: false, changed: false, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: URL, payload: body() });
    expect(res.statusCode).toBe(200);
    expect(invalidateItemFetchCache).not.toHaveBeenCalled();
  });

  it('names each changed field in errors[] on a refusal', async () => {
    vi.mocked(attachVerification).mockResolvedValue({
      ok: false,
      status: 409,
      error: 'DETAILS_CHANGED',
      message: 'the profile changed after it was signed',
      changed_fields: ['name', 'phone'],
    });
    const app = await buildApp();
    const res = await app.inject({ method: 'PUT', url: URL, payload: body() });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      status: 409,
      code: 'details_changed',
      error: 'DETAILS_CHANGED',
      errors: [
        { code: 'field_changed', pointer: '/item_state/name' },
        { code: 'field_changed', pointer: '/item_state/phone' },
      ],
    });
  });

  it('scopes an Idempotency-Key to the item', async () => {
    vi.mocked(attachVerification).mockResolvedValue({ ok: true, created: true, changed: true, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
    const app = await buildApp();
    await app.inject({ method: 'PUT', url: URL, payload: body(), headers: { 'idempotency-key': 'k1' } });
    expect(attachVerification).toHaveBeenCalledWith(
      expect.objectContaining({ idempotency: expect.objectContaining({ route: `items.verification.put:${ITEM_ID}`, key: 'k1' }) }),
    );
  });
});
