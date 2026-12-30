/**
 * The voice fence on the three calls kept for voice bots until the rollover
 * ends (#1266), with the real route gate, number resolver and refusals. None
 * of the three carries the caller's number. The handlers are replaced: what
 * they answer is tested beside each route.
 */
import { Writable } from 'node:stream';
import Fastify, { type FastifyReply, type FastifyRequest, type InjectOptions } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { st } = vi.hoisted(() => ({ st: { principal: 'voice-bot', count: 1, redisDown: false } }));

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/utils/service_principal', () => ({ resolveServicePrincipal: async () => st.principal }));
vi.mock('@api/db/secondary/redis', () => ({ redis: { status: 'ready' } }));
vi.mock('@/utils/rate_window', () => ({
  incrWithinWindowAtomic: async () => {
    if (st.redisDown) throw new Error('redis down');
    return st.count;
  },
}));
// As the real one after a service key is verified.
vi.mock('@api/plugins/auth/auth_middleware', async () => {
  const { voiceRouteGate } = await import('@/services/authz/voice_fence');
  return {
    auth_middleware_if_enabled: async (request: FastifyRequest, reply: FastifyReply) => {
      Object.assign(request, { user: { id: 'usr_bot' }, service_client_id: st.principal });
      await voiceRouteGate(request, reply);
    },
  };
});

const { authConfig } = await import('@/config');
const { registerRouteAccess } = await import('@/plugins/route_access');
const { fetch_actions } = await import('@/routes/v1/action/fetch_actions');
const { update_action_status } = await import('@/routes/v1/action/update_action_status');
const { item_lifecycle } = await import('@/routes/v1/item/lifecycle');

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
const ACTION = '33333333-3333-4333-8333-333333333333';
const LIMIT = 10;

const CALLS: [string, InjectOptions][] = [
  ['GET /action/fetch', { method: 'GET', url: `/action/fetch?acting_as_user_id=${ACCOUNT}&item_id=${ITEM}` }],
  [
    'POST /action/update-status',
    {
      method: 'POST',
      url: '/action/update-status',
      payload: [{ action_id: ACTION, action_status: 'cancelled', acting_as_user_id: ACCOUNT }],
    },
  ],
  ['POST /item/lifecycle', { method: 'POST', url: '/item/lifecycle', payload: { item_id: ITEM, action: 'pause' } }],
];

async function send(call: InjectOptions) {
  let logged = '';
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logged += String(chunk);
      done();
    },
  });
  // The request line holds the full URL; only what the fence logs is under test.
  const app = Fastify({ logger: { level: 'info', stream }, disableRequestLogging: true });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerRouteAccess(app);
  app.addHook('onRoute', (route) => {
    route.handler = async () => ({ handled: true });
    route.schema = { ...route.schema, response: undefined };
  });
  await app.register(fetch_actions, { prefix: '/action' });
  await app.register(update_action_status, { prefix: '/action' });
  await app.register(item_lifecycle, { prefix: '/item' });
  const res = await app.inject(call);
  await app.close();
  const lines = logged
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { res, logged, named: (msg: string) => lines.filter((line) => line.msg === msg) };
}

beforeEach(() => {
  st.principal = 'voice-bot';
  st.count = 1;
  st.redisDown = false;
  authConfig.voice_client_ids = ['voice-bot'];
  authConfig.voice_rate_limit_per_minute = LIMIT;
  authConfig.voice_fence_mode = 'log';
});

describe.each(CALLS)('%s from a voice bot', (_name, call) => {
  it('passes in log mode and logs the missing number once, naming no one', async () => {
    const { res, logged, named } = await send(call);
    expect(res.json()).toEqual({ handled: true });
    const refusals = named('voice_fence_would_refuse');
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ voice_fence: 'VOICE_CALLER_NUMBER_MISSING', principal: 'voice-bot' });
    for (const id of [ACCOUNT, ITEM, ACTION]) expect(logged).not.toContain(id);
  });

  it('is refused in enforce mode', async () => {
    authConfig.voice_fence_mode = 'enforce';
    const { res } = await send(call);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'VOICE_CALLER_NUMBER_MISSING' });
  });

  it('passes at the per-minute limit and is refused past it, in log mode', async () => {
    st.count = LIMIT;
    expect((await send(call)).res.statusCode).toBe(200);
    st.count = LIMIT + 1;
    const { res } = await send(call);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ error: 'RATE_LIMITED' });
    expect(res.headers['retry-after']).toBe('60');
  });

  it('passes when Redis is down, with a warning', async () => {
    st.redisDown = true;
    const { res, named } = await send(call);
    expect(res.statusCode).toBe(200);
    expect(named('voice_rate_limit_unavailable')).toHaveLength(1);
  });

  it.each([
    ['the fence is off', () => (authConfig.voice_fence_mode = 'off')],
    [
      'the caller is not a voice bot',
      () => {
        authConfig.voice_fence_mode = 'enforce';
        st.principal = 'aggregator-dpg';
      },
    ],
  ])('is untouched, limit included, when %s', async (_when, arrange) => {
    arrange();
    st.count = LIMIT + 1;
    const { res, logged } = await send(call);
    expect(res.json()).toEqual({ handled: true });
    expect(logged).not.toContain('voice_');
  });
});
