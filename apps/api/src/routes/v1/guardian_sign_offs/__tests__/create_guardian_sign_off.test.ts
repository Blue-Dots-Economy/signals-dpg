import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/services/consent/guardian_sign_off', () => ({ planSignOff: vi.fn(), writeSignOff: vi.fn() }));
vi.mock('@/services/authz/scoped_write_gate', () => ({ guardianCodeApproves: vi.fn() }));
vi.mock('@/services/authz/caller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/authz/caller')>()),
  assertCustody: vi.fn(async () => 'ok'),
}));
vi.mock('@/services/consent/latest_consent', () => ({ serialiseRows: vi.fn(async () => []) }));
vi.mock('@/utils/publish_item_event', () => ({ publishItemEvent: vi.fn(async () => undefined) }));
vi.mock('@/utils/item_fetch_cache_invalidate', () => ({ invalidateItemFetchCache: vi.fn(async () => undefined) }));
vi.mock('@/services/idempotency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/idempotency')>()),
  findStoredResponse: vi.fn(async () => ({ kind: 'none' })),
  saveResponse: vi.fn(async () => undefined),
}));

const { planSignOff, writeSignOff } = await import('@/services/consent/guardian_sign_off');
const { guardianCodeApproves } = await import('@/services/authz/scoped_write_gate');
const { assertCustody } = await import('@/services/authz/caller');
const { publishItemEvent } = await import('@/utils/publish_item_event');
const { saveResponse } = await import('@/services/idempotency');
const { create_guardian_sign_off } = await import('../create_guardian_sign_off.js');

const ITEM = '1c4396c3-1dd2-4fb8-ad20-28364249871b';
const payload = { item_id: ITEM, network: 'blue_dot', statements: [{ category: 'profile_creation', version: 1 }] };
const plan = { ok: true as const } as never;

async function buildApp(who: 'owner' | 'service' | 'child' = 'owner') {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    if (who === 'service') Object.assign(req, { user: { id: 'svc' }, service_client_id: 'svc' });
    else Object.assign(req, { user: { id: 'u1' } });
    if (who === 'child') Object.assign(req, { subject_scope: { identity_id: 'idn' }, guardian_approved: true });
  });
  await app.register(create_guardian_sign_off, { prefix: '/guardian-sign-offs' });
  return app;
}
const post = async (app: Awaited<ReturnType<typeof buildApp>>) =>
  app.inject({ method: 'POST', url: '/guardian-sign-offs', payload });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(planSignOff).mockResolvedValue(plan);
  vi.mocked(guardianCodeApproves).mockResolvedValue(true);
  vi.mocked(writeSignOff).mockImplementation(async (_b, _p, ctx) => {
    const signed = { ok: true as const, rows: [] };
    await ctx.inTransaction?.('tx' as never, signed);
    return signed;
  });
});

describe('POST /guardian-sign-offs', () => {
  it('refuses any caller but the signed-in person', async () => {
    const res = await post(await buildApp('service'));
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('u18_not_allowed');
    expect(planSignOff).not.toHaveBeenCalled();
  });

  it('answers a refused plan before any code is sent', async () => {
    vi.mocked(planSignOff).mockResolvedValue({
      ok: false,
      status: 409,
      error: 'CONSENT_VERSION_STALE',
      message: 'm',
      current_version: 2,
    });
    const res = await post(await buildApp());
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'consent_version_stale', current_version: 2 });
    expect(guardianCodeApproves).not.toHaveBeenCalled();
  });

  it('leaves the reply to the code check when it does not approve', async () => {
    vi.mocked(guardianCodeApproves).mockImplementation(async (_req, reply) => {
      await reply.code(428).send({
        type: 'https://docs.bluedotseconomy.org/errors/guardian_otp_required',
        title: 'Precondition Required',
        status: 428,
        detail: 'm',
        code: 'guardian_otp_required',
        request_id: 'r',
        error: 'GUARDIAN_OTP_REQUIRED',
        message: 'm',
        sent_to: '***1234',
      });
      return false;
    });
    const res = await post(await buildApp());
    expect(res.statusCode).toBe(428);
    expect(writeSignOff).not.toHaveBeenCalled();
  });

  it('records after the code, publishes a promotion, and stores the answer', async () => {
    const changed = { item_id: ITEM, item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0' };
    const signed = { ok: true as const, rows: [], changed, message: 'limit' };
    vi.mocked(writeSignOff).mockImplementation(async (_b, _p, ctx) => {
      await ctx.inTransaction?.('tx' as never, signed);
      return signed;
    });
    const res = await post(await buildApp());
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toEqual({ item_id: ITEM, records: [], message: 'limit' });
    expect(publishItemEvent).toHaveBeenCalledWith({ ...changed, op: 'upsert' }, expect.anything());
    // Stored in the sign-off's own transaction.
    expect(saveResponse).toHaveBeenCalledWith('tx', null, 201, expect.anything());
    const reachable = vi.mocked(planSignOff).mock.calls[0]?.[2];
    await reachable?.({ item_id: ITEM, created_by: 'u1', custodian_org_id: null } as never);
    expect(assertCustody).toHaveBeenCalled();
  });

  it('asks no second code in a child session the gate approved', async () => {
    const res = await post(await buildApp('child'));
    expect(res.statusCode).toBe(201);
    expect(guardianCodeApproves).not.toHaveBeenCalled();
  });

  it('answers 500 when the write or the stored answer fails (they commit together)', async () => {
    vi.mocked(saveResponse).mockRejectedValueOnce(new Error('store'));
    expect((await post(await buildApp())).statusCode).toBe(500);
    vi.mocked(writeSignOff).mockRejectedValueOnce(new Error('db'));
    const res = await post(await buildApp());
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe('consent_write_failed');
  });
});
