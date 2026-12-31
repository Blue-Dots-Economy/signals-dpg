/**
 * POST /api/v1/item/lifecycle for voice bots (#1266): what the route adds to
 * `changeItemLifecycle`, which is replaced here. The service's own rules are in
 * change_lifecycle.test.ts; the two together in items_update.integration.test.ts.
 */
import { Writable } from 'node:stream';
import Fastify, { type FastifyBaseLogger, type FastifyRequest } from 'fastify';
import { DrizzleQueryError } from 'drizzle-orm';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestLogOptions } from '@/request_log';

const { changeItemLifecycle, isOrgMember, caller } = vi.hoisted(() => ({
  changeItemLifecycle: vi.fn(),
  isOrgMember: vi.fn(),
  caller: { auth: {} as object, acting_org: undefined as object | undefined },
}));

vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware_if_enabled: async (request: FastifyRequest) => {
    Object.assign(request, caller.auth);
  },
}));
// As the real one: it reads the user that auth set, so it must run after it.
vi.mock('@/middleware/acting_org_optional', () => ({
  acting_org_preHandler_optional: async (request: FastifyRequest) => {
    if (request.user) Object.assign(request, { acting_org: caller.acting_org });
  },
}));
vi.mock('@/services/items/change_lifecycle', async (importOriginal) => ({
  LIFECYCLE_REFUSAL_MESSAGES: (await importOriginal<typeof import('@/services/items/change_lifecycle')>())
    .LIFECYCLE_REFUSAL_MESSAGES,
  changeItemLifecycle,
}));
vi.mock('@/services/item_service', () => ({
  LIVE_LIMIT_UNPAUSE_MESSAGE: 'LIVE_LIMIT_UNPAUSE',
  WARD_LIMIT_MESSAGE: () => 'WARD_LIMIT',
}));
vi.mock('../../action/_resolve_service_participant.js', () => ({ is_org_member: isOrgMember }));
vi.mock('@/utils/service_principal', () => ({ resolveServicePrincipal: async () => 'voice-bot' }));

const { default: legacy_item_routes } = await import('../legacy_item_routes');

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const OWNER = 'person-a';
const BOT = { user: { id: 'usr_bot' }, service_client_id: 'voice-bot' };
const SERVICE_ORG = { org_id: 'org_ns', org_type: 'network_service', service_user_id: 'usr_bot' };
const AGGREGATOR = { ...SERVICE_ORG, org_id: 'org_agg', org_type: 'aggregator' };

let logged = '';

async function post(payload: object = { item_id: ITEM_ID, action: 'pause' }) {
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
  await app.register(legacy_item_routes, { prefix: '/item' });
  const res = await app.inject({ method: 'POST', url: '/item/lifecycle', payload });
  await app.close();
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  caller.auth = BOT;
  caller.acting_org = SERVICE_ORG;
  isOrgMember.mockResolvedValue(true);
  // As the service: it asks `mayChange` about the stored owner before anything else.
  changeItemLifecycle.mockImplementation(
    async (input: { item_id: string; mayChange: (createdBy: string) => boolean }) =>
      input.mayChange(OWNER)
        ? {
            item_id: input.item_id,
            item_network: 'blue_dot',
            item_domain: 'seeker',
            item_type: 'profile_1.0',
            previous_status: 'live',
            lifecycle_status: 'paused',
            retired: false,
            counterparties: [],
          }
        : { forbidden: true },
  );
});

describe('POST /item/lifecycle — who may call', () => {
  it("changes an item the bot does not own, and answers only the old two fields", async () => {
    const res = await post();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ item_id: ITEM_ID, lifecycle_status: 'paused' });
    expect(changeItemLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ item_id: ITEM_ID, action: 'pause', actor: 'service:voice-bot' }),
    );
    expect(res.headers.sunset).toBe('Sun, 28 Mar 2027 00:00:00 GMT');
    expect(res.headers.link).toContain('/api/v1/voice/profiles/{item_id}/status');
    expect(logged).toContain('rollover_call');
  });

  it('refuses a signed-in person, their own item included', async () => {
    caller.auth = { user: { id: OWNER } };
    caller.acting_org = undefined;
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'SERVICE_CALLER_REQUIRED' });
    expect(changeItemLifecycle).not.toHaveBeenCalled();
  });

  it.each([
    { who: 'an aggregator', acting_org: AGGREGATOR },
    { who: 'no org', acting_org: undefined },
  ])('403 ITEM_NOT_OWNED_BY_USER for a service acting for $who', async ({ acting_org }) => {
    caller.acting_org = acting_org;
    const res = await post();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'ITEM_NOT_OWNED_BY_USER', message: 'You do not own this item' });
  });
});

describe('POST /item/lifecycle — membership of the acting org', () => {
  it.each(['pause', 'unpause'])('403 ACTING_ORG_NOT_MEMBER on %s, before the item is read', async (action) => {
    isOrgMember.mockResolvedValue(false);
    const res = await post({ item_id: ITEM_ID, action });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({
      error: 'ACTING_ORG_NOT_MEMBER',
      message: 'the calling service user is not a member of the org named in x-acting-org-id.',
    });
    expect(isOrgMember).toHaveBeenCalledWith('usr_bot', 'org_ns');
    expect(changeItemLifecycle).not.toHaveBeenCalled();
  });

  it('500, and no change, when the membership cannot be read', async () => {
    isOrgMember.mockRejectedValue(new Error('down'));
    const res = await post();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'INTERNAL_SERVER_ERROR', message: 'Failed to update item lifecycle' });
    expect(changeItemLifecycle).not.toHaveBeenCalled();
  });
});

describe('POST /item/lifecycle — answers of the last release', () => {
  it.each([
    [{ notFound: true }, 404, { error: 'ITEM_NOT_FOUND', message: 'Item not found' }],
    [
      { liveLimitReached: true },
      409,
      { error: 'PROFILE_LIMIT_REACHED', limit_type: 'live', message: 'LIVE_LIMIT_UNPAUSE' },
    ],
    [{ wardLimitReached: true }, 409, { error: 'GUARDIAN_WARD_LIMIT', message: 'WARD_LIMIT' }],
    [
      { consentWithdrawn: 'profile' },
      422,
      {
        error: 'CONSENT_REQUIRED',
        message: 'Consent for this profile was withdrawn; give it again before resuming the profile.',
      },
    ],
    [
      { consentWithdrawn: 'account' },
      422,
      {
        error: 'CONSENT_REQUIRED',
        message:
          'Platform terms or privacy consent was withdrawn on this network; give it again before making changes.',
      },
    ],
    [
      { invalidAction: 'PAUSE_NOT_ENABLED' },
      409,
      { error: 'PAUSE_NOT_ENABLED', message: 'Pause is not enabled for this network' },
    ],
    [
      { invalidAction: 'PAUSE_REQUIRES_LIVE' },
      409,
      { error: 'INVALID_LIFECYCLE_ACTION', message: 'pause is only valid on a live item' },
    ],
    [
      { invalidAction: 'UNPAUSE_REQUIRES_PAUSED' },
      409,
      { error: 'INVALID_LIFECYCLE_ACTION', message: 'unpause is only valid on a paused item' },
    ],
    [
      { invalidAction: 'ALREADY_RETIRED' },
      409,
      { error: 'INVALID_LIFECYCLE_ACTION', message: 'this profile is retired and cannot change state' },
    ],
  ])('%j', async (refusal, status, body) => {
    changeItemLifecycle.mockResolvedValue(refusal);
    const res = await post();
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual(body);
  });

  it('500 INTERNAL_SERVER_ERROR when the change throws', async () => {
    changeItemLifecycle.mockRejectedValue(new Error('down'));
    const res = await post();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'INTERNAL_SERVER_ERROR', message: 'Failed to update item lifecycle' });
    expect(logged).toContain('Failed to update item lifecycle');
  });

  it('logs a failed query without its values, from the route and from the service', async () => {
    const failed = () => new DrizzleQueryError('update items', ['a private value'], Object.assign(new Error('gone'), { code: '40001' }));
    changeItemLifecycle.mockImplementation(async ({ log }: { log: FastifyBaseLogger }) => {
      log.warn({ err: failed() }, 'from the service');
      throw failed();
    });
    expect((await post()).statusCode).toBe(500);
    const lines = logged.split('\n').filter((line) => line.includes('"err"')).map((line) => JSON.parse(line));
    expect(lines).toMatchObject([
      { msg: 'from the service', err: { code: '40001' } },
      { msg: 'Failed to update item lifecycle', item_id: ITEM_ID, action: 'pause', err: { code: '40001' } },
    ]);
    expect(logged).not.toContain('a private value');
  });

  it.each([
    { item_id: 'nope', action: 'pause' },
    { item_id: ITEM_ID, action: 'live' },
    // The last release retired; a bot may only pause and unpause.
    { item_id: ITEM_ID, action: 'retire' },
  ])('400 for %j', async (payload) => {
    expect((await post(payload)).statusCode).toBe(400);
    expect(changeItemLifecycle).not.toHaveBeenCalled();
  });
});
