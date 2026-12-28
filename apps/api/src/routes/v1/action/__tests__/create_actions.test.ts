import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { BulkItemResult } from '@/utils/bulk_runner';
import type { PerformedAction } from '@/services/actions/perform_actions';

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/services/actions/perform_actions', () => ({ performActions: vi.fn() }));
vi.mock('@/services/idempotency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/idempotency')>()),
  findStoredResponse: vi.fn(async () => ({ kind: 'none' })),
  saveResponse: vi.fn(async () => undefined),
}));

const { performActions } = await import('@/services/actions/perform_actions');
const { findStoredResponse, saveResponse } = await import('@/services/idempotency');
const { create_actions } = await import('../create_actions.js');

const SOURCE_ID = '0b4396c3-1dd2-4fb8-ad20-28364249871a';
const TARGET_ID = '1c4396c3-1dd2-4fb8-ad20-28364249871b';
const ACTION_ID = '2d4396c3-1dd2-4fb8-ad20-28364249871c';

const entry = (overrides: Record<string, unknown> = {}) => ({
  action_type: 'apply',
  source_item: { item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0', item_id: SOURCE_ID },
  target_item: {
    item_network: 'blue_dot',
    item_domain: 'provider',
    item_type: 'job_posting_1.0',
    item_id: TARGET_ID,
    item_instance_url: 'http://localhost:2742',
  },
  ...overrides,
});

const CREATED = {
  action_id: ACTION_ID,
  action_type: 'apply',
  action_status: 'pending',
  update_count: 0,
  source_item_id: SOURCE_ID,
  target_item_id: TARGET_ID,
};

type Who = 'owner' | 'org' | 'forwarded' | 'service-without-org';

async function buildApp(who: Who = 'owner') {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    if (who === 'owner') Object.assign(req, { user: { id: 'acct-1' } });
    else Object.assign(req, { service_client_id: 'aggregator-dpg' });
    if (who === 'org' || who === 'forwarded') {
      Object.assign(req, { acting_org: { org_id: 'org-1', org_type: 'aggregator', service_user_id: 'svc-1' } });
    }
    if (who === 'forwarded') {
      Object.assign(req, { forwarded_user: { sub: 'kc-sub', user_id: 'coord-1', azp: 'aggregator-portal', roles: [] } });
    }
  });
  await app.register(create_actions, { prefix: '/actions' });
  return app;
}

const ok = (results: BulkItemResult<PerformedAction>[], summary = { total: results.length, succeeded: 1, failed: 0 }) => ({ results, summary });

describe('POST /actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findStoredResponse).mockResolvedValue({ kind: 'none' });
    vi.mocked(saveResponse).mockResolvedValue(undefined);
  });

  it('refuses a service caller acting for no org before performing anything', async () => {
    const app = await buildApp('service-without-org');
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry() });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'MISSING_ACTING_ORG', code: 'missing_acting_org' });
    expect(performActions).not.toHaveBeenCalled();
  });

  it('creates one action as 201 with its Location, on the self channel for an owner', async () => {
    vi.mocked(performActions).mockResolvedValue(ok([{ index: 0, status: 'success' as const, ...CREATED }]));
    const app = await buildApp('owner');
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry() });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(CREATED);
    expect(res.headers.location).toBe(`/api/v1/actions/${ACTION_ID}`);
    const [items, options] = vi.mocked(performActions).mock.calls[0]!;
    expect(items).toEqual([expect.objectContaining({ action_type: 'apply' })]);
    expect(options.channel).toBe('self');
  });

  it('performs an org caller on the external channel', async () => {
    vi.mocked(performActions).mockResolvedValue(ok([{ index: 0, status: 'success' as const, ...CREATED }]));
    const app = await buildApp('org');
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry() });
    expect(res.statusCode).toBe(201);
    expect(vi.mocked(performActions).mock.calls[0]![1].channel).toBe('external');
  });

  it('records the forwarded coordinator as the creator, not the paired service', async () => {
    vi.mocked(performActions).mockResolvedValue(ok([{ index: 0, status: 'success' as const, ...CREATED }]));
    const app = await buildApp('forwarded');
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry() });
    expect(res.statusCode).toBe(201);
    expect(vi.mocked(performActions).mock.calls[0]![1].actor).toBe('account:coord-1');
  });

  it('records the calling service as the creator of an org action on its own token', async () => {
    vi.mocked(performActions).mockResolvedValue(ok([{ index: 0, status: 'success' as const, ...CREATED }]));
    const app = await buildApp('org');
    await app.inject({ method: 'POST', url: '/actions', payload: entry() });
    expect(vi.mocked(performActions).mock.calls[0]![1].actor).toBe('service:aggregator-dpg');
  });

  it('refuses acting_as_user_id rather than ignoring it', async () => {
    const app = await buildApp('org');
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry({ acting_as_user_id: 'u-2' }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('INVALID_REQUEST');
    expect(performActions).not.toHaveBeenCalled();
  });

  it('answers a failed single action as problem details with the standard code and fields', async () => {
    vi.mocked(performActions).mockResolvedValue(
      ok(
        [
          {
            index: 0,
            status: 'error' as const,
            error: 'INVALID_ACTION_REQUEST',
            message: 'requirements invalid',
            fields: { 'answers.notice': 'is required' },
          },
        ],
        { total: 1, succeeded: 0, failed: 1 },
      ),
    );
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry() });
    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({
      status: 422,
      error: 'REQUIREMENTS_INVALID',
      code: 'requirements_invalid',
      detail: 'requirements invalid',
      errors: [{ code: 'invalid', pointer: '/requirements_snapshot/answers/notice', detail: 'is required' }],
    });
    expect(saveResponse).not.toHaveBeenCalled();
  });

  it('carries sent_to on a guardian OTP refusal', async () => {
    // The bulk runner copies a failure's extras (here the masked OTP contact) onto its result.
    const refusal = { index: 0, status: 'error' as const, error: 'GUARDIAN_OTP_REQUIRED', message: 'otp sent', sent_to: '+91******89' };
    vi.mocked(performActions).mockResolvedValue(ok([refusal]));
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry() });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'guardian_otp_required', sent_to: '+91******89' });
  });

  it('answers 500 when the service returns no result for the action', async () => {
    vi.mocked(performActions).mockResolvedValue({ results: [], summary: { total: 1, succeeded: 0, failed: 0 } });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry() });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe('INTERNAL_SERVER_ERROR');
  });

  it('answers a request-level rejection as 400', async () => {
    vi.mocked(performActions).mockResolvedValue({ requestError: { code: 'BULK_LIMIT_EXCEEDED', message: 'too many' } });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/actions', payload: [entry(), entry()] });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'BULK_LIMIT_EXCEEDED', message: 'too many' });
  });

  it('answers an array body with 200 and a standard result per entry, stored under the key', async () => {
    vi.mocked(performActions).mockResolvedValue(
      ok(
        [
          { index: 0, status: 'success' as const, ...CREATED },
          { index: 1, status: 'error' as const, error: 'ACTION_LIMIT_REACHED', message: 'cap reached' },
        ],
        { total: 2, succeeded: 1, failed: 1 },
      ),
    );
    const app = await buildApp('org');
    const res = await app.inject({
      method: 'POST',
      url: '/actions',
      payload: [entry(), entry()],
      headers: { 'idempotency-key': 'batch-1' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.results[0]).toMatchObject({ status: 'success', action_id: ACTION_ID });
    expect(body.results[1]).toMatchObject({ status: 'error' as const, error: 'PAIR_CAP_REACHED', code: 'pair_cap_reached' });
    expect(body.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
    expect(saveResponse).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ key: 'batch-1', route: 'actions.create' }),
      200,
      body,
    );
  });

  it('stores a created action under the Idempotency-Key and replays it with its Location', async () => {
    vi.mocked(performActions).mockResolvedValue(ok([{ index: 0, status: 'success' as const, ...CREATED }]));
    const app = await buildApp();
    const first = await app.inject({ method: 'POST', url: '/actions', payload: entry(), headers: { 'idempotency-key': 'k1' } });
    expect(first.statusCode).toBe(201);
    expect(saveResponse).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: 'k1' }), 201, CREATED);

    vi.mocked(findStoredResponse).mockResolvedValue({ kind: 'replay', status: 201, body: CREATED });
    const retry = await app.inject({ method: 'POST', url: '/actions', payload: entry(), headers: { 'idempotency-key': 'k1' } });
    expect(retry.statusCode).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.headers.location).toBe(`/api/v1/actions/${ACTION_ID}`);
    expect(performActions).toHaveBeenCalledTimes(1);
  });

  it('still answers 201 when storing the answer fails for a reason other than a key race', async () => {
    vi.mocked(performActions).mockResolvedValue(ok([{ index: 0, status: 'success' as const, ...CREATED }]));
    vi.mocked(saveResponse).mockRejectedValue(new Error('db down'));
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry(), headers: { 'idempotency-key': 'k2' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(CREATED);
  });

  it("answers the winner's stored answer when the save loses a race on the same key", async () => {
    vi.mocked(performActions).mockResolvedValue(ok([{ index: 0, status: 'success' as const, ...CREATED }]));
    vi.mocked(saveResponse).mockRejectedValue(
      Object.assign(new Error('duplicate'), { code: '23505', constraint: 'idempotency_key_pkey' }),
    );
    vi.mocked(findStoredResponse)
      .mockResolvedValueOnce({ kind: 'none' })
      .mockResolvedValueOnce({ kind: 'replay', status: 201, body: CREATED });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry(), headers: { 'idempotency-key': 'k3' } });
    expect(res.statusCode).toBe(201);
    expect(res.headers['idempotent-replayed']).toBe('true');
  });

  it('replays a same-key twin that made the action when the pair cap refuses this one', async () => {
    vi.mocked(performActions).mockResolvedValue(
      ok([{ index: 0, status: 'error' as const, error: 'ACTION_LIMIT_REACHED', message: 'cap reached' }]),
    );
    vi.mocked(findStoredResponse)
      .mockResolvedValueOnce({ kind: 'none' }) // before the handler
      .mockResolvedValueOnce({ kind: 'none' }) // twin not stored yet
      .mockResolvedValueOnce({ kind: 'replay', status: 201, body: CREATED });
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry(), headers: { 'idempotency-key': 'k4' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(CREATED);
    expect(findStoredResponse).toHaveBeenCalledTimes(3);
  });

  it('checks for a twin once on any other refusal, then answers the problem', async () => {
    vi.mocked(performActions).mockResolvedValue(
      ok([{ index: 0, status: 'error' as const, error: 'TARGET_ITEM_NOT_FOUND', message: 'no such item' }]),
    );
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/actions', payload: entry(), headers: { 'idempotency-key': 'k5' } });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'ITEM_NOT_FOUND', code: 'item_not_found' });
    expect(findStoredResponse).toHaveBeenCalledTimes(2);
  });
});
