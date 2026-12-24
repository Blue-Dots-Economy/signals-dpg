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
const { findStoredResponse } = await import('@/services/idempotency');
const { aggregator_verification_attach } = await import('../verification_attach.js');

const ITEM_ID = '0b4396c3-1dd2-4fb8-ad20-28364249871a';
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
  await app.register(aggregator_verification_attach);
  return app;
}

const body = (overrides: Record<string, unknown> = {}) => ({
  item_id: ITEM_ID,
  source: 'individual',
  signed_record: { id: 'x' },
  ...overrides,
});

describe('POST /item/verification/attach', () => {
  beforeEach(() => vi.clearAllMocks());

  it('403s without an aggregator acting organisation', async () => {
    const app = await buildApp('network_service');
    const res = await app.inject({ method: 'POST', url: '/item/verification/attach', payload: body() });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('ACTING_ORG_TYPE_NOT_ALLOWED');
    expect(attachVerification).not.toHaveBeenCalled();
  });

  it('400s when upload_id does not match the source', async () => {
    const app = await buildApp();
    const bulkWithout = await app.inject({ method: 'POST', url: '/item/verification/attach', payload: body({ source: 'bulk_upload' }) });
    const individualWith = await app.inject({ method: 'POST', url: '/item/verification/attach', payload: body({ upload_id: 'u1' }) });
    expect(bulkWithout.statusCode).toBe(400);
    expect(individualWith.statusCode).toBe(400);
  });

  it('201s on a new record, passes the acting organisation and sweeps the fetch cache', async () => {
    vi.mocked(attachVerification).mockResolvedValue({ ok: true, created: true, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/item/verification/attach', payload: body({ source: 'bulk_upload', upload_id: 'u1' }) });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(SUCCESS);
    expect(attachVerification).toHaveBeenCalledWith(
      expect.objectContaining({ actor: 'service:aggregator-dpg', actingOrgId: 'org-1', source: 'bulk_upload', uploadId: 'u1' }),
    );
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('blue_dot', 'seeker');
  });

  it('200s on a repeated attach without sweeping, and still answers when the sweep fails', async () => {
    vi.mocked(attachVerification).mockResolvedValueOnce({ ok: true, created: false, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
    const app = await buildApp();
    const repeat = await app.inject({ method: 'POST', url: '/item/verification/attach', payload: body() });
    expect(repeat.statusCode).toBe(200);
    expect(invalidateItemFetchCache).not.toHaveBeenCalled();

    vi.mocked(attachVerification).mockResolvedValueOnce({ ok: true, created: true, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
    vi.mocked(invalidateItemFetchCache).mockRejectedValueOnce(new Error('redis down'));
    const created = await app.inject({ method: 'POST', url: '/item/verification/attach', payload: body() });
    expect(created.statusCode).toBe(201);
  });

  it('passes a refusal through with its status and changed fields', async () => {
    vi.mocked(attachVerification).mockResolvedValue({
      ok: false,
      status: 409,
      error: 'DETAILS_CHANGED',
      message: 'the profile changed after it was signed',
      changed_fields: ['name'],
    });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/item/verification/attach', payload: body() });
    expect(res.statusCode).toBe(409);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({
      status: 409,
      code: 'details_changed',
      error: 'DETAILS_CHANGED',
      message: 'the profile changed after it was signed',
      detail: 'the profile changed after it was signed',
      changed_fields: ['name'],
    });
  });

  it('passes the ticks and revokes to the service, with no signed record', async () => {
    vi.mocked(attachVerification).mockResolvedValue({
      ok: true,
      created: true,
      network: 'blue_dot',
      domain: 'seeker',
      body: { ...SUCCESS, status: 'pending', signed: false },
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/item/verification/attach',
      payload: { item_id: ITEM_ID, source: 'individual', verify: { name: 'h1' }, revoke: ['phone'] },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ status: 'pending', signed: false, verified_fields: ['name'], version: 2 });
    expect(attachVerification).toHaveBeenCalledWith(
      expect.objectContaining({ verify: { name: 'h1' }, revoke: ['phone'], signedRecord: null }),
    );
  });

  it('keeps changed_fields on a 422 for a tick with no value', async () => {
    vi.mocked(attachVerification).mockResolvedValue({
      ok: false,
      status: 422,
      error: 'MISSING_VALUE',
      message: 'a field to verify has no value',
      changed_fields: ['dob'],
    });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/item/verification/attach', payload: body({ verify: { dob: 'h' } }) });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'missing_value', changed_fields: ['dob'] });
  });

  describe('Idempotency-Key', () => {
    const url = '/item/verification/attach';
    beforeEach(() => vi.mocked(findStoredResponse).mockResolvedValue({ kind: 'none' }));

    it('passes a key scoped to the caller org and route to the service', async () => {
      vi.mocked(attachVerification).mockResolvedValue({ ok: true, created: true, network: 'blue_dot', domain: 'seeker', body: SUCCESS });
      const app = await buildApp();
      const res = await app.inject({ method: 'POST', url, payload: body(), headers: { 'idempotency-key': 'k1' } });
      expect(res.statusCode).toBe(201);
      expect(attachVerification).toHaveBeenCalledWith(
        expect.objectContaining({ idempotency: expect.objectContaining({ callerId: 'anonymous|org-1', route: 'aggregator.verification.attach', key: 'k1' }) }),
      );
    });

    it('replays a stored response without attaching again', async () => {
      vi.mocked(findStoredResponse).mockResolvedValue({ kind: 'replay', status: 201, body: SUCCESS });
      const app = await buildApp();
      const res = await app.inject({ method: 'POST', url, payload: body(), headers: { 'idempotency-key': 'k1' } });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual(SUCCESS);
      expect(res.headers['idempotent-replayed']).toBe('true');
      expect(attachVerification).not.toHaveBeenCalled();
    });

    it('422s when the key was used with a different body', async () => {
      vi.mocked(findStoredResponse).mockResolvedValue({ kind: 'mismatch' });
      const app = await buildApp();
      const res = await app.inject({ method: 'POST', url, payload: body(), headers: { 'idempotency-key': 'k1' } });
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('replays the winner when a concurrent request with the key committed first', async () => {
      vi.mocked(attachVerification).mockRejectedValue({ code: '23505', constraint: 'idempotency_key_pkey' });
      vi.mocked(findStoredResponse)
        .mockResolvedValueOnce({ kind: 'none' })
        .mockResolvedValueOnce({ kind: 'replay', status: 201, body: SUCCESS });
      const app = await buildApp();
      const res = await app.inject({ method: 'POST', url, payload: body(), headers: { 'idempotency-key': 'k1' } });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual(SUCCESS);
    });
  });
});
