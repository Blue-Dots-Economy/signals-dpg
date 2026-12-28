import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/services/actions/change_action_status', () => ({ changeActionStatuses: vi.fn() }));
vi.mock('@/services/idempotency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/idempotency')>()),
  findStoredResponse: vi.fn(async () => ({ kind: 'none' })),
  saveResponse: vi.fn(async () => undefined),
}));

const { changeActionStatuses } = await import('@/services/actions/change_action_status');
const { findStoredResponse, saveResponse } = await import('@/services/idempotency');
const { change_action_status } = await import('../change_action_status.js');

const ACTION_ID = '2d4396c3-1dd2-4fb8-ad20-28364249871c';
const LEGACY = { action_id: ACTION_ID, action_type: 'apply', action_status: 'accepted', update_count: 1 };
const CHANGED = { ...LEGACY, version: 2 };

type Who = 'owner' | 'org' | 'service-without-org';

async function buildApp(who: Who = 'owner') {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    if (who === 'owner') Object.assign(req, { user: { id: 'acct-1' } });
    else Object.assign(req, { service_client_id: 'aggregator-dpg' });
    if (who === 'org') {
      Object.assign(req, { acting_org: { org_id: 'org-1', org_type: 'aggregator', service_user_id: 'svc-1' } });
    }
  });
  await app.register(change_action_status, { prefix: '/actions' });
  return app;
}

const one = { method: 'POST' as const, url: `/actions/${ACTION_ID}/status` };
const batch = { method: 'POST' as const, url: '/actions/status-changes' };

describe('POST /actions/{action_id}/status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findStoredResponse).mockResolvedValue({ kind: 'none' });
    vi.mocked(saveResponse).mockResolvedValue(undefined);
  });

  it('refuses a service caller acting for no org', async () => {
    const app = await buildApp('service-without-org');
    const res = await app.inject({ ...one, payload: { action_status: 'accepted' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('MISSING_ACTING_ORG');
    expect(changeActionStatuses).not.toHaveBeenCalled();
  });

  it('changes the status with the path id, on the self channel for an owner, strict entries', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({ results: [{ index: 0, status: 'success', ...CHANGED }] });
    const app = await buildApp('owner');
    const res = await app.inject({ ...one, payload: { action_status: 'accepted', remarks: 'ok' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(LEGACY);
    expect(res.headers.deprecation).toMatch(/^@\d+$/);
    const [items, options] = vi.mocked(changeActionStatuses).mock.calls[0]!;
    expect(items).toEqual([{ action_status: 'accepted', remarks: 'ok', action_id: ACTION_ID }]);
    expect(options).toMatchObject({ channel: 'self', strictEntries: true, entryShape: 'action_status', actor: 'account:acct-1' });
    expect(options.hiddenFrom).toBeTypeOf('function');
  });

  it('stores the answer inside the status write transaction under a key scoped to the action', async () => {
    vi.mocked(changeActionStatuses).mockImplementation(async (_items, options) => {
      await options.inTransaction?.({} as never, CHANGED);
      return { results: [{ index: 0, status: 'success', ...CHANGED }] };
    });
    const app = await buildApp('org');
    const res = await app.inject({ ...one, payload: { action_status: 'accepted' }, headers: { 'idempotency-key': 'k1' } });
    expect(res.statusCode).toBe(200);
    expect(vi.mocked(changeActionStatuses).mock.calls[0]![1].channel).toBe('external');
    expect(saveResponse).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ key: 'k1', route: `actions.status:${ACTION_ID}` }),
      200,
      CHANGED,
    );
  });

  it('refuses acting_as_user_id and a non-uuid action id', async () => {
    const app = await buildApp('org');
    const extra = await app.inject({ ...one, payload: { action_status: 'accepted', acting_as_user_id: 'u-2' } });
    const badId = await app.inject({ method: 'POST', url: '/actions/not-a-uuid/status', payload: { action_status: 'accepted' } });
    expect(extra.statusCode).toBe(400);
    expect(badId.statusCode).toBe(400);
    expect(changeActionStatuses).not.toHaveBeenCalled();
  });

  it('answers a refused change as problem details with the standard code', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({
      results: [{ index: 0, status: 'error', error: 'RECEIVER_ALREADY_ACTED', message: 'already answered' }],
    });
    const app = await buildApp();
    const res = await app.inject({ ...one, payload: { action_status: 'accepted' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'INVALID_STATUS_TRANSITION', code: 'invalid_status_transition' });
  });

  it("answers a retry that lost the race with the first request's stored 200", async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({
      results: [{ index: 0, status: 'error', error: 'RECEIVER_ALREADY_ACTED', message: 'already answered' }],
    });
    vi.mocked(findStoredResponse)
      .mockResolvedValueOnce({ kind: 'none' })
      .mockResolvedValueOnce({ kind: 'replay', status: 200, body: CHANGED });
    const app = await buildApp();
    const res = await app.inject({ ...one, payload: { action_status: 'accepted' }, headers: { 'idempotency-key': 'k2' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(res.json()).toEqual(LEGACY);
  });

  it('answers 500 when the service returns no result', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({ results: [] });
    const app = await buildApp();
    const res = await app.inject({ ...one, payload: { action_status: 'accepted' } });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe('INTERNAL_SERVER_ERROR');
  });
});

describe('POST /actions/status-changes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findStoredResponse).mockResolvedValue({ kind: 'none' });
    vi.mocked(saveResponse).mockResolvedValue(undefined);
  });

  it('refuses a service caller acting for no org', async () => {
    const app = await buildApp('service-without-org');
    const res = await app.inject({ ...batch, payload: [{ action_id: ACTION_ID, action_status: 'accepted' }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('MISSING_ACTING_ORG');
  });

  it('answers a request-level rejection as 400', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({ requestError: { code: 'BULK_EMPTY', message: 'no entries' } });
    const app = await buildApp();
    const res = await app.inject({ ...batch, payload: [] });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'BULK_EMPTY', message: 'no entries' });
  });

  it('answers 200 with a standard result per entry and stores it under the key', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({
      results: [
        { index: 0, status: 'success', ...CHANGED },
        { index: 1, status: 'error', error: 'NOT_TARGET_ITEM_OWNER', message: 'not yours' },
      ],
      summary: { total: 2, succeeded: 1, failed: 1 },
    });
    const app = await buildApp('org');
    const payload = [
      { action_id: ACTION_ID, action_status: 'accepted' },
      { action_id: ACTION_ID, action_status: 'rejected' },
    ];
    const res = await app.inject({ ...batch, payload, headers: { 'idempotency-key': 'b1' } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.results[1]).toMatchObject({ error: 'INVALID_STATUS_TRANSITION', code: 'invalid_status_transition' });
    expect(vi.mocked(changeActionStatuses).mock.calls[0]![0]).toEqual(payload);
    expect(vi.mocked(changeActionStatuses).mock.calls[0]![1].channel).toBe('external');
    expect(saveResponse).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ key: 'b1', route: 'actions.status-changes' }),
      200,
      expect.objectContaining({ summary: body.summary }),
    );
  });

  it('still answers 200 when storing the batch answer fails', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({
      results: [{ index: 0, status: 'success', ...CHANGED }],
      summary: { total: 1, succeeded: 1, failed: 0 },
    });
    vi.mocked(saveResponse).mockRejectedValue(new Error('db down'));
    const app = await buildApp();
    const res = await app.inject({
      ...batch,
      payload: [{ action_id: ACTION_ID, action_status: 'accepted' }],
      headers: { 'idempotency-key': 'b2' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().summary).toEqual({ total: 1, succeeded: 1, failed: 0 });
  });
});
