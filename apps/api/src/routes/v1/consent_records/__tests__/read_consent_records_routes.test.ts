import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/services/consent/read_consent_records', () => ({ listConsentRecords: vi.fn(), getConsentRecord: vi.fn() }));

const { listConsentRecords, getConsentRecord } = await import('@/services/consent/read_consent_records');
const { list_consent_records } = await import('../list_consent_records.js');
const { get_consent_record } = await import('../get_consent_record.js');

const ID = '2d4396c3-1dd2-4fb8-ad20-28364249871c';
const record = {
  consent_record_id: ID,
  account_id: '0b4396c3-1dd2-4fb8-ad20-28364249871a',
  network: 'blue_dot',
  brand: null,
  category: 'platform_terms',
  item_id: null,
  action_id: null,
  action_type: null,
  stage: null,
  decision: 'given',
  version: 1,
  variant: 'adult',
  given_by: 'self',
  actor: 'account:x',
  on_behalf_org_id: null,
  channel: 'self',
  is_current: true,
  recorded_at: '2026-12-22T10:00:00.000Z',
} as const;

async function buildApp(withUser = true) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    if (withUser) Object.assign(req, { user: { id: 'u1' } });
    else Object.assign(req, { user: { id: 'svc' }, service_client_id: 'svc' });
  });
  await app.register(list_consent_records, { prefix: '/consent-records' });
  await app.register(get_consent_record, { prefix: '/consent-records' });
  return app;
}

beforeEach(() => vi.clearAllMocks());

describe('GET /consent-records', () => {
  it('answers a page', async () => {
    vi.mocked(listConsentRecords).mockResolvedValue({ ok: true, data: [record], next_cursor: 'c' });
    const res = await (await buildApp()).inject({ method: 'GET', url: '/consent-records?latest=true&category=platform_terms,privacy' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ data: [record], next_cursor: 'c' });
    expect(vi.mocked(listConsentRecords).mock.calls[0]?.[1]).toMatchObject({
      latest: true,
      category: ['platform_terms', 'privacy'],
      limit: 50,
    });
  });

  it('answers a refusal as a problem, and 400 for a service caller acting for no org', async () => {
    vi.mocked(listConsentRecords).mockResolvedValue({ ok: false, status: 404, error: 'ACCOUNT_NOT_FOUND', message: 'm' });
    const res = await (await buildApp()).inject({ method: 'GET', url: '/consent-records' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('account_not_found');
    expect((await (await buildApp(false)).inject({ method: 'GET', url: '/consent-records' })).statusCode).toBe(400);
    expect((await (await buildApp()).inject({ method: 'GET', url: '/consent-records?category=nope' })).statusCode).toBe(400);
  });
});

describe('GET /consent-records/{id}', () => {
  it('answers the record with a fixed ETag', async () => {
    vi.mocked(getConsentRecord).mockResolvedValue({ ok: true, record });
    const res = await (await buildApp()).inject({ method: 'GET', url: `/consent-records/${ID}` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers.etag).toBe(`"${ID}"`);
  });

  it('answers a refusal, and 400 for a service caller acting for no org', async () => {
    vi.mocked(getConsentRecord).mockResolvedValue({ ok: false, status: 404, error: 'CONSENT_RECORD_NOT_FOUND', message: 'm' });
    expect((await (await buildApp()).inject({ method: 'GET', url: `/consent-records/${ID}` })).statusCode).toBe(404);
    expect((await (await buildApp(false)).inject({ method: 'GET', url: `/consent-records/${ID}` })).statusCode).toBe(400);
  });
});
