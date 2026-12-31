/**
 * POST /api/v1/action/update-status for voice bots (#1266): what the route adds
 * to `changeActionStatuses`, which is replaced here. The two together are
 * covered by service_on_behalf.integration.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { DrizzleQueryError } from 'drizzle-orm';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestLogOptions } from '@/request_log';
import type { ActionRow, StatusChangeOptions } from '@/services/actions/change_action_status';

const { changeActionStatuses, lookupParticipant, isOrgMember, minorItemIds } = vi.hoisted(() => ({
  changeActionStatuses: vi.fn(),
  lookupParticipant: vi.fn(),
  isOrgMember: vi.fn(),
  minorItemIds: vi.fn(),
}));

vi.mock('@api/plugins/auth/auth_middleware', () => ({ auth_middleware_if_enabled: async () => {} }));
vi.mock('@/services/actions/change_action_status', () => ({ changeActionStatuses }));
vi.mock('@/services/minor_profile', () => ({ minorItemIds }));
vi.mock('@/utils/service_principal', () => ({ resolveServicePrincipal: async () => 'voice-bot' }));
vi.mock('../_resolve_service_participant.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_resolve_service_participant')>()),
  lookup_participant_age: lookupParticipant,
  is_org_member: isOrgMember,
}));

const { update_action_status } = await import('../update_action_status');

const A = 'person-a';
const B = 'person-b';
const ACTION = { source_item_owner: A, source_item_id: 'item-a', target_item_owner: B, target_item_id: 'item-b' } as ActionRow;
const SERVICE_ORG = { org_id: 'org_ns', org_type: 'network_service', service_user_id: 'usr_bot' };
const BOT = { user: { id: 'usr_bot' }, service_client_id: 'voice-bot', acting_org: SERVICE_ORG };

let logged = '';

async function post(payload: unknown, caller: object = BOT) {
  logged = '';
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logged += String(chunk);
      done();
    },
  });
  // The log options of the real app.
  const app = Fastify({ ...requestLogOptions, logger: { ...requestLogOptions.logger, stream } });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('onRequest', async (request) => {
    Object.assign(request, caller);
  });
  await app.register(update_action_status);
  const res = await app.inject({ method: 'POST', url: '/update-status', payload: payload as object });
  await app.close();
  return res;
}

const entry = (person?: string, over: object = {}) => ({
  action_id: randomUUID(),
  action_status: 'rejected',
  ...(person === undefined ? {} : { acting_as_user_id: person }),
  ...over,
});

/** What the service answers for `raw`; it calls `inTransaction` only when it wrote a change. */
const unchanged = (raw: unknown) => {
  const { action_id, action_status } = raw as { action_id: string; action_status: string };
  return {
    results: [{ index: 0, status: 'success', action_id, action_type: 'apply', action_status, update_count: 1, version: 2 }],
  };
};

const optionsOf = (call: number): StatusChangeOptions => changeActionStatuses.mock.calls[call]?.[1];

beforeEach(() => {
  vi.clearAllMocks();
  lookupParticipant.mockImplementation(async (id: string) => ({ id, age: 30 }));
  isOrgMember.mockResolvedValue(true);
  minorItemIds.mockResolvedValue(new Set());
  changeActionStatuses.mockImplementation(async ([raw]: unknown[], options: StatusChangeOptions) => {
    const outcome = unchanged(raw);
    await options.inTransaction?.({} as never, outcome.results[0] as never);
    return outcome;
  });
});

describe('POST /action/update-status', () => {
  it('takes one object, and answers in the old shape without a version', async () => {
    const body = entry(A);
    const res = await post(body);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      results: [
        { index: 0, status: 'success', action_id: body.action_id, action_type: 'apply', action_status: 'rejected', update_count: 1 },
      ],
      summary: { total: 1, succeeded: 1, failed: 0 },
    });
    expect(res.headers.sunset).toBe('Sun, 28 Mar 2027 00:00:00 GMT');
    expect(res.headers.link).toContain('/api/v1/voice/requests/{action_id}/status');
  });

  it('refuses a signed-in person', async () => {
    const res = await post(entry(A), { user: { id: A } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'SERVICE_CALLER_REQUIRED' });
    expect(changeActionStatuses).not.toHaveBeenCalled();
  });

  it('fails only the entry that names no person', async () => {
    const res = await post([entry(), entry(A)]);
    expect(res.statusCode).toBe(207);
    expect(res.json().results).toMatchObject([{ index: 0, error: 'ACTING_AS_REQUIRED' }, { index: 1, status: 'success' }]);
    expect(changeActionStatuses).toHaveBeenCalledTimes(1);
  });

  it('CANNOT_OVERRIDE_SELF without an acting org', async () => {
    const res = await post(entry(A), { ...BOT, acting_org: undefined });
    expect(res.statusCode).toBe(422);
    expect(res.json().results[0]).toMatchObject({ error: 'CANNOT_OVERRIDE_SELF' });
  });

  it.each([
    { why: 'an aggregator org', org: { ...SERVICE_ORG, org_type: 'aggregator' }, member: true, error: 'ACTING_ORG_TYPE_NOT_ALLOWED' },
    { why: 'an org the caller is not in', org: SERVICE_ORG, member: false, error: 'ACTING_ORG_NOT_MEMBER' },
  ])('$error for $why', async ({ org, member, error }) => {
    isOrgMember.mockResolvedValue(member);
    const res = await post(entry(A), { ...BOT, acting_org: org });
    expect(res.statusCode).toBe(422);
    expect(res.json().results[0]).toMatchObject({ error });
    expect(changeActionStatuses).not.toHaveBeenCalled();
  });

  it('refuses a minor before anything about the request is read', async () => {
    lookupParticipant.mockResolvedValue({ id: A, age: 15 });
    const res = await post(entry(A));
    expect(res.json().results[0]).toMatchObject({ error: 'MINOR_ACTION_CHANNEL_BLOCKED' });
    expect(changeActionStatuses).not.toHaveBeenCalled();
  });

  it("acts only on the named person's own side, by the stored id, on the external channel", async () => {
    lookupParticipant.mockImplementation(async (id: string) => ({ id: id.toLowerCase(), age: 30 }));
    await post([entry(A.toUpperCase()), entry(B)]);
    const [a, b] = [optionsOf(0), optionsOf(1)];
    expect(a).toMatchObject({ channel: 'external', repeatSucceeds: true, actor: 'service:voice-bot' });
    expect(a.consentContext).toMatchObject({ actor: 'service:voice-bot', onBehalfOrgId: 'org_ns' });
    expect(await a.resolveParty(ACTION, 'source')).toEqual({ ok: true, userId: A });
    expect(await a.resolveParty(ACTION, 'target')).toMatchObject({ ok: false, failure: { errorCode: 'NOT_TARGET_ITEM_OWNER' } });
    expect(await b.resolveParty(ACTION, 'target')).toEqual({ ok: true, userId: B });
    expect(await b.resolveParty(ACTION, 'source')).toMatchObject({ ok: false, failure: { errorCode: 'NOT_SOURCE_ITEM_OWNER' } });
  });

  it("refuses a minor's profile the person holds", async () => {
    minorItemIds.mockResolvedValue(new Set(['item-a']));
    await post(entry(A));
    expect(await optionsOf(0).resolveParty(ACTION, 'source')).toMatchObject({
      ok: false,
      failure: { errorCode: 'MINOR_ACTION_CHANNEL_BLOCKED' },
    });
    expect(minorItemIds).toHaveBeenCalledWith(['item-a']);
  });

  it('sends the service only the old fields', async () => {
    await post(entry(A, { remarks: 'r', version: 9 }));
    expect(changeActionStatuses.mock.calls[0]?.[0]).toEqual([
      { action_id: expect.any(String), action_status: 'rejected', remarks: 'r' },
    ]);
  });

  it('gives each entry its own failure and carries on after an unexpected one', async () => {
    changeActionStatuses
      .mockResolvedValueOnce({ results: [{ index: 0, status: 'error', error: 'PROFILE_NOT_LIVE', message: 'not live' }] })
      .mockRejectedValueOnce(new Error('down'));
    const res = await post([entry(A), entry(B), entry(A), { action_id: 'nope', acting_as_user_id: A }]);
    expect(res.statusCode).toBe(207);
    expect(res.json().results).toMatchObject([
      { index: 0, error: 'PROFILE_NOT_LIVE', message: 'not live' },
      { index: 1, error: 'INTERNAL_SERVER_ERROR' },
      { index: 2, status: 'success' },
      { index: 3, error: 'INVALID_PAYLOAD' },
    ]);
    expect(res.json().summary).toEqual({ total: 4, succeeded: 1, failed: 3 });
  });

  it('400 for an empty list', async () => {
    const res = await post([]);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'BULK_EMPTY_ARRAY' });
  });

  it('400 for a list over the limit', async () => {
    const res = await post(Array.from({ length: 101 }, () => entry(A)));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'BULK_LIMIT_EXCEEDED' });
  });

  it('logs who acted for whom, and never the remarks, even when a query fails', async () => {
    // Logged by the service, then by the route when the service throws it.
    changeActionStatuses.mockImplementationOnce(async (_items: unknown[], options: StatusChangeOptions) => {
      const err = new DrizzleQueryError('update x', ['my secret remark'], new Error('gone'));
      options.log.error({ err }, 'failed');
      throw err;
    });
    await post([entry(A, { remarks: 'my secret remark' }), entry(B, { remarks: 'my secret remark' })]);
    expect(logged).toContain('"msg":"failed"');
    expect(logged).toContain('"msg":"action update-status unexpected error"');
    expect(logged).toContain('"participant_user_id":"person-b"');
    expect(logged).not.toContain('"participant_user_id":"person-a"');
    expect(logged).not.toContain('my secret remark');
  });

  it('does not log a repeat that changed nothing as a change', async () => {
    changeActionStatuses.mockImplementationOnce(async ([raw]: unknown[]) => unchanged(raw));
    const res = await post([entry(A), entry(B)]);
    expect(res.json().summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
    expect(logged).not.toContain('"participant_user_id":"person-a"');
    expect(logged).toContain('"participant_user_id":"person-b"');
  });

  it("tells the service each entry's place in the caller's list, for its logs", async () => {
    await post([entry(A), entry(), entry(B)]);
    expect([optionsOf(0).firstIndex, optionsOf(1).firstIndex]).toEqual([0, 2]);
  });
});
