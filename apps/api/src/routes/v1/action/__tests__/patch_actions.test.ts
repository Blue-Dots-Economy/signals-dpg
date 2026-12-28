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
const { patch_actions } = await import('../patch_actions.js');

const ACTION_ID = '2d4396c3-1dd2-4fb8-ad20-28364249871c';
const CHANGED = { action_id: ACTION_ID, action_type: 'apply', action_status: 'accepted', update_count: 1, version: 2 };

async function buildApp() {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addContentTypeParser('application/merge-patch+json', { parseAs: 'string' }, app.getDefaultJsonParser('error', 'error'));
  app.addHook('preHandler', async (req) => {
    Object.assign(req, { user: { id: 'acct-1' } });
  });
  await app.register(patch_actions, { prefix: '/actions' });
  return app;
}

describe('PATCH /actions/{action_id}', () => {
  beforeEach(() => vi.clearAllMocks());

  it('changes the status with the path id and answers the new version', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({ results: [{ index: 0, status: 'success', ...CHANGED }] });
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/actions/${ACTION_ID}`,
      headers: { 'content-type': 'application/merge-patch+json' },
      payload: JSON.stringify({ status: 'accepted', remarks: 'ok' }),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual(CHANGED);
    expect(res.headers.deprecation).toBeUndefined();
    const [items, options] = vi.mocked(changeActionStatuses).mock.calls[0]!;
    expect(items).toEqual([{ status: 'accepted', remarks: 'ok', action_id: ACTION_ID }]);
    expect(options).toMatchObject({ entryShape: 'status', channel: 'self' });
  });

  it('refuses a field a caller cannot change', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'PATCH', url: `/actions/${ACTION_ID}`, payload: { status: 'accepted', action_type: 'x' } });
    expect(res.statusCode).toBe(400);
    expect(changeActionStatuses).not.toHaveBeenCalled();
  });

  it('takes the version from If-Match and answers a stale one 412', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({
      results: [{ index: 0, status: 'error', error: 'ACTION_CONFLICT', message: 'changed since' }],
    });
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/actions/${ACTION_ID}`,
      headers: { 'if-match': '"3"' },
      payload: { status: 'accepted' },
    });
    expect(res.statusCode).toBe(412);
    expect(res.json()).toMatchObject({ code: 'precondition_failed' });
    expect(vi.mocked(changeActionStatuses).mock.calls[0]![0]).toEqual([
      { status: 'accepted', action_id: ACTION_ID, version: 3 },
    ]);
  });

  it('refuses an If-Match that is not a version, before any change', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PATCH',
      url: `/actions/${ACTION_ID}`,
      headers: { 'if-match': 'W/"abc"' },
      payload: { status: 'accepted' },
    });
    expect(res.statusCode).toBe(412);
    expect(changeActionStatuses).not.toHaveBeenCalled();
  });

  it('answers a failed change as problem details', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({
      results: [{ index: 0, status: 'error', error: 'ACTION_CONFLICT', message: 'changed since' }],
    });
    const app = await buildApp();
    const res = await app.inject({ method: 'PATCH', url: `/actions/${ACTION_ID}`, payload: { status: 'accepted' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'action_conflict' });
  });
});

describe('PATCH /actions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('passes each entry on in the status shape and answers one result per entry', async () => {
    vi.mocked(changeActionStatuses).mockResolvedValue({
      results: [
        { index: 0, status: 'success', ...CHANGED },
        { index: 1, status: 'error', error: 'ACTION_CONFLICT', message: 'changed since' },
      ],
      summary: { total: 2, succeeded: 1, failed: 1 },
    });
    const app = await buildApp();
    const payload = [
      { action_id: ACTION_ID, status: 'accepted', version: 1 },
      { action_id: ACTION_ID, status: 'rejected', version: 1 },
    ];
    const res = await app.inject({ method: 'PATCH', url: '/actions', payload });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.results[0]).toEqual({ index: 0, status: 'success', ...CHANGED });
    expect(body.results[1]).toMatchObject({ index: 1, code: 'action_conflict' });
    expect(body.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
    const [items, options] = vi.mocked(changeActionStatuses).mock.calls[0]!;
    expect(items).toEqual(payload);
    expect(options.entryShape).toBe('status');
  });
});
