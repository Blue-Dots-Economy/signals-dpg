import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest, type InjectOptions, type LightMyRequestResponse } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

const ITEM = '0190a000-0000-7000-8000-000000000001';
const CHILD = '0190a000-0000-7000-8000-000000000002';
const GUARDIAN = '0190a000-0000-7000-8000-00000000000a';

const deps = vi.hoisted(() => ({
  gate: vi.fn((): { ok: true } | { ok: false; code: string; message: string } => ({ ok: true })),
  caller: vi.fn((_r: unknown): Record<string, unknown> => ({ kind: 'owner', account_id: GUARDIAN })),
  assign: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true })),
}));
vi.mock('@/services/auth/minor_sessions', () => ({ minorSessionsGate: () => deps.gate() }));
vi.mock('@/services/authz/caller', () => ({ resolveCaller: (r: unknown) => deps.caller(r) }));
vi.mock('@/services/items/assign_subject', () => ({
  assignProfileToChild: (...a: unknown[]) => deps.assign(...a),
}));

const { assign_subject } = await import('../assign_subject');

async function inject(opts: InjectOptions, scoped = false, cookie = true): Promise<LightMyRequestResponse> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (request: FastifyRequest) => {
    if (scoped) request.subject_scope = { identity_id: CHILD };
    if (cookie) request.session_subject = GUARDIAN;
  });
  await app.register(assign_subject, { prefix: '/api/v1/items' });
  await app.ready();
  const res = await app.inject(opts);
  await app.close();
  return res;
}

const post = (body: unknown = { identity_id: CHILD }): InjectOptions => ({
  method: 'POST',
  url: `/api/v1/items/${ITEM}/subject`,
  payload: body as Record<string, unknown>,
});

beforeEach(() => vi.clearAllMocks());

describe('POST /items/{item_id}/subject', () => {
  it("assigns the guardian's minor profile to their child", async () => {
    const res = await inject(post());

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ item_id: ITEM, identity_id: CHILD });
    expect(deps.assign).toHaveBeenCalledWith({
      itemId: ITEM,
      identityId: CHILD,
      guardianId: GUARDIAN,
      actor: `account:${GUARDIAN}`,
    });
  });

  it('refuses while MINOR_SESSIONS_ENABLED is off', async () => {
    deps.gate.mockReturnValueOnce({ ok: false, code: 'MINOR_SESSIONS_DISABLED', message: 'off' });
    const res = await inject(post());
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'MINOR_SESSIONS_DISABLED' });
    expect(deps.assign).not.toHaveBeenCalled();
  });

  it('refuses an org caller', async () => {
    deps.caller.mockReturnValueOnce({ kind: 'org', org_id: 'o', org_type: 'aggregator', via: 'service' });
    const res = await inject(post());
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'GUARDIAN_ONLY' });
    expect(deps.assign).not.toHaveBeenCalled();
  });

  it('refuses an owner that is not a browser session', async () => {
    const res = await inject(post(), false, false);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'GUARDIAN_ONLY' });
    expect(deps.assign).not.toHaveBeenCalled();
  });

  it("refuses a child's own session", async () => {
    const res = await inject(post(), true);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'GUARDIAN_ONLY' });
    expect(deps.assign).not.toHaveBeenCalled();
  });

  it.each([
    ['ITEM_NOT_FOUND', 404],
    ['IDENTITY_NOT_FOUND', 404],
    ['NOT_A_MINOR_PROFILE', 409],
    ['ITEM_RETIRED', 409],
    ['PROFILE_ALREADY_ASSIGNED', 409],
    ['SUBJECT_CONTACT_MISMATCH', 409],
  ])('answers %s with %i', async (code, status) => {
    deps.assign.mockResolvedValueOnce({ ok: false, code });
    const res = await inject(post());
    expect(res.statusCode).toBe(status);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ error: code });
  });

  it('rejects a body without an identity id', async () => {
    const res = await inject(post({}));
    expect(res.statusCode).toBe(400);
  });
});
