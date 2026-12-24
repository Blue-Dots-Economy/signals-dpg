import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

const TX = { tx: true };
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { transaction: async (fn: (tx: unknown) => unknown) => fn(TX) },
}));
// is_current comes from the ledger read; here the freshly written row is current.
vi.mock('@/services/consent/latest_consent', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/consent/latest_consent')>();
  const { serialiseConsentRecord } = await import('@/services/consent/serialise_consent_record');
  return { ...real, serialiseRows: async (rows: never[]) => rows.map((r) => serialiseConsentRecord(r, true)) };
});
vi.mock('@/services/consent/create_consent_record', () => ({ createConsentRecord: vi.fn() }));
vi.mock('@/utils/publish_item_event', () => ({ publishItemEvent: vi.fn(async () => undefined) }));
vi.mock('@/utils/item_fetch_cache_invalidate', () => ({ invalidateItemFetchCache: vi.fn(async () => undefined) }));
vi.mock('@/services/idempotency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/idempotency')>()),
  findStoredResponse: vi.fn(async () => ({ kind: 'none' })),
  saveResponse: vi.fn(async () => undefined),
}));

const { createConsentRecord } = await import('@/services/consent/create_consent_record');
const { publishItemEvent } = await import('@/utils/publish_item_event');
const { invalidateItemFetchCache } = await import('@/utils/item_fetch_cache_invalidate');
const { saveResponse } = await import('@/services/idempotency');
const { create_consent_records } = await import('../create_consent_records.js');

const ACCOUNT = '0b4396c3-1dd2-4fb8-ad20-28364249871a';
const RECORD = '2d4396c3-1dd2-4fb8-ad20-28364249871c';
const ITEM = '1c4396c3-1dd2-4fb8-ad20-28364249871b';

const row = {
  id: RECORD,
  seq: 1,
  level: 'user',
  consentCategory: 'terms',
  actionType: null,
  actionStage: null,
  userId: ACCOUNT,
  itemId: null,
  actionId: null,
  network: 'blue_dot',
  brand: null,
  documentVersion: 1,
  source: 'consent_records',
  acceptedAt: new Date('2026-12-22T10:00:00Z'),
  createdAt: new Date('2026-12-22T10:00:00Z'),
  metadata: null,
  decision: 'given',
  givenBy: 'self',
  variant: 'adult',
  actorAccountId: ACCOUNT,
  actorClientId: null,
  onBehalfOrgId: null,
  channel: 'self',
  idempotencyKey: null,
};

type Who = 'owner' | 'org' | 'service-without-org';

async function buildApp(who: Who = 'owner') {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    if (who === 'owner') Object.assign(req, { user: { id: ACCOUNT } });
    else Object.assign(req, { user: { id: 'svc-user' }, service_client_id: 'aggregator-dpg' });
    if (who === 'org') Object.assign(req, { acting_org: { org_id: 'org-1', org_type: 'aggregator', service_user_id: 'svc-1' } });
  });
  await app.register(create_consent_records, { prefix: '/consent-records' });
  return app;
}

const entry = { network: 'blue_dot', category: 'platform_terms', version: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createConsentRecord).mockResolvedValue({ ok: true, row });
});

describe('POST /consent-records', () => {
  it('refuses a service caller acting for no org', async () => {
    const res = await (await buildApp('service-without-org')).inject({ method: 'POST', url: '/consent-records', payload: entry });
    expect(res.statusCode).toBe(400);
    expect(createConsentRecord).not.toHaveBeenCalled();
  });

  it('records one: 201, Location, serialised record, answer stored', async () => {
    const res = await (await buildApp()).inject({ method: 'POST', url: '/consent-records', payload: entry });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers.location).toBe(`/api/v1/consent-records/${RECORD}`);
    expect(res.json()).toMatchObject({
      consent_record_id: RECORD,
      category: 'platform_terms',
      actor: `account:${ACCOUNT}`,
      is_current: true,
      recorded_at: '2026-12-22T10:00:00.000Z',
    });
    expect(vi.mocked(createConsentRecord).mock.calls[0]?.[1]).toMatchObject({
      actor: `account:${ACCOUNT}`,
      guardianApproved: false,
      exec: TX,
    });
    // The answer is stored in the same transaction as the rows.
    expect(saveResponse).toHaveBeenCalledWith(TX, null, 201, expect.anything());
  });

  it('answers 200 with the held record when the same consent is already current; nothing published', async () => {
    vi.mocked(createConsentRecord).mockResolvedValue({ ok: true, row, existing: true });
    const res = await (await buildApp()).inject({ method: 'POST', url: '/consent-records', payload: entry });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers.location).toBeUndefined();
    expect(res.json()).toMatchObject({ consent_record_id: RECORD, is_current: true });
    expect(saveResponse).toHaveBeenCalledWith(TX, null, 200, expect.anything());
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('passes the org caller with a service actor', async () => {
    await (await buildApp('org')).inject({ method: 'POST', url: '/consent-records', payload: { ...entry, account_id: ACCOUNT } });
    expect(vi.mocked(createConsentRecord).mock.calls[0]?.[1]).toMatchObject({
      caller: { kind: 'org', org_id: 'org-1' },
      actor: 'service:aggregator-dpg',
    });
  });

  it('answers a refusal as problem details carrying current_version', async () => {
    vi.mocked(createConsentRecord).mockResolvedValue({
      ok: false,
      status: 409,
      error: 'CONSENT_VERSION_STALE',
      message: 'stale',
      current_version: 3,
    });
    const res = await (await buildApp()).inject({ method: 'POST', url: '/consent-records', payload: entry });
    expect(res.statusCode).toBe(409);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ code: 'consent_version_stale', error: 'CONSENT_VERSION_STALE', current_version: 3 });
  });

  it('answers 500 consent_write_failed when the write throws', async () => {
    vi.mocked(createConsentRecord).mockRejectedValue(new Error('db down'));
    const res = await (await buildApp()).inject({ method: 'POST', url: '/consent-records', payload: entry });
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe('consent_write_failed');
  });

  it('publishes and invalidates after a lifecycle change, and carries a message', async () => {
    const changed = { item_id: ITEM, item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0' };
    vi.mocked(createConsentRecord).mockResolvedValue({ ok: true, row, changed, message: 'limit' });
    const res = await (await buildApp()).inject({ method: 'POST', url: '/consent-records', payload: entry });
    expect(res.json().message).toBe('limit');
    expect(publishItemEvent).toHaveBeenCalledWith({ ...changed, op: 'upsert' }, expect.anything());
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('blue_dot', 'seeker');
  });

  it('records a batch with a result per entry, including invalid entries', async () => {
    vi.mocked(createConsentRecord)
      .mockResolvedValueOnce({ ok: true, row })
      .mockResolvedValueOnce({ ok: false, status: 409, error: 'CONSENT_VERSION_STALE', message: 'stale', current_version: 2 });
    const res = await (await buildApp()).inject({
      method: 'POST',
      url: '/consent-records',
      payload: [entry, entry, { category: 'nope' }],
    });
    expect(res.statusCode, res.body).toBe(200);
    const json = res.json();
    expect(json.summary).toEqual({ total: 3, succeeded: 1, failed: 2 });
    expect(json.results[0]).toMatchObject({ index: 0, status: 'success', consent_record_id: RECORD });
    expect(json.results[1]).toMatchObject({ status: 'error', code: 'consent_version_stale', current_version: 2 });
    expect(json.results[2]).toMatchObject({ status: 'error', code: 'validation_failed' });
  });

  it('a failed store of the idempotent answer fails the request, so the rows roll back', async () => {
    vi.mocked(saveResponse).mockRejectedValueOnce(new Error('store failed'));
    const res = await (await buildApp()).inject({ method: 'POST', url: '/consent-records', payload: entry });
    expect(res.statusCode).toBe(500);
    expect(publishItemEvent).not.toHaveBeenCalled();
  });
});

