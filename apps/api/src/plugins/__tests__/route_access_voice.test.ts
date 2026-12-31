import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import z from '@dpg/schemas';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const st = vi.hoisted(() => ({ signIn: { ok: true, client_id: 'voice-raya' } as unknown, profile: null as unknown, overRate: false, admitted: true }));
vi.mock('@/config', () => ({ authConfig: { phone_countries: ['IN'], qr_rate_limit_per_minute: 1 } }));
vi.mock('@/services/voice/voice_key', () => ({ signInVoiceBot: async () => st.signIn }));
vi.mock('@/services/voice/voice_caller', () => ({
  findVoiceCaller: async (phone: string) => (phone.endsWith('99') ? 'minor' : { phone, contact_id: 'c1', account_id: 'a1' }),
  findVoiceProfile: async () => st.profile,
}));
vi.mock('@/services/authz/voice_limits', () => ({
  RATE_WINDOW_SEC: 60,
  NUMBERS_WINDOW_SEC: 3600,
  overVoiceRateLimit: async () => st.overRate,
  admitVoiceNumber: async () => st.admitted,
  countVoiceNumber: async () => undefined,
}));
const { registerRouteAccess } = await import('../route_access');

const VOICE = { rbac: { access: 'voice' as const } };
const caller = { 'x-caller-phone': '+919876543210' };
const handled = vi.fn();

async function build() {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerRouteAccess(app);
  // Declares nothing but its rule and a strict 200, as a route that forgot the checks would.
  const schema = { response: { 200: z.object({ ok: z.literal(true) }) } };
  const handler = async () => {
    handled();
    return { ok: true as const };
  };
  app.get('/api/v1/voice/probe', { config: VOICE, schema }, handler);
  app.post('/api/v1/voice/items/:item_id', { config: VOICE, schema: { ...schema, body: z.object({ n: z.number() }) } }, handler);
  await app.ready();
  return app;
}

beforeEach(() => {
  Object.assign(st, { signIn: { ok: true, client_id: 'voice-raya' }, profile: { item_id: 'i1' }, overRate: false, admitted: true });
  handled.mockClear();
});

describe('voice routes', () => {
  it('answer a signed-in bot that names the caller', async () => {
    const app = await build();
    const res = await app.inject({ url: '/api/v1/voice/probe', headers: caller });
    expect(res.json()).toEqual({ ok: true });
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await app.inject({ url: '/api/v1/voice/probe?caller_phone=919876543210' })).json()).toEqual({ ok: true });
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['missing', 401, 'UNAUTHORIZED'],
    ['invalid', 401, 'INVALID_API_KEY'],
    ['limited', 429, 'RATE_LIMITED'],
    ['unavailable', 503, 'IDENTITY_PROVIDER_UNAVAILABLE'],
  ])('refuse a %s key before reading the body', async (reason, status, code) => {
    st.signIn = { ok: false, reason };
    const app = await build();
    const res = await app.inject({ method: 'POST', url: '/api/v1/voice/items/i1', headers: { ...caller, 'content-type': 'application/json' }, payload: '{' });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ ok: false, code });
    expect((await app.inject({ method: 'HEAD', url: '/api/v1/voice/probe', headers: caller })).statusCode).toBe(status);
    expect(handled).not.toHaveBeenCalled();
  });

  it.each([
    ['no number', {}, {}, 400, 'CALLER_PHONE_REQUIRED'],
    ['two numbers', { caller_phone: '+919876543211' }, caller, 400, 'CALLER_PHONE_CONFLICT'],
    ['a minor', { caller_phone: '+919876543299' }, {}, 200, 'U18_NOT_ALLOWED'],
  ])('refuse %s', async (_name, body, headers, status, code) => {
    const app = await build();
    const res = await app.inject({ method: 'POST', url: '/api/v1/voice/items/i1', headers, payload: { n: 1, ...body } });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ ok: false, code });
    expect(handled).not.toHaveBeenCalled();
  });

  it('refuse a profile the caller may not use, and past either limit', async () => {
    const app = await build();
    const post = () => app.inject({ method: 'POST', url: '/api/v1/voice/items/i1', headers: caller, payload: { n: 1 } });
    expect((await post()).json()).toEqual({ ok: true });
    st.profile = null;
    expect((await post()).json()).toMatchObject({ ok: false, code: 'ITEM_NOT_FOUND' });
    st.admitted = false;
    expect(await post()).toMatchObject({ statusCode: 429, headers: { 'retry-after': '3600' } });
    st.overRate = true;
    expect(await post()).toMatchObject({ statusCode: 429, headers: { 'retry-after': '60' } });
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/api/v1/voice/x', { access: 'signed_in' as const }],
    ['/api/v1/voice', { access: 'public' as const }],
    ['/api/v1/items', { access: 'voice' as const }],
  ])('stop the app starting when %s declares %j', async (url, rbac) => {
    const app = Fastify();
    registerRouteAccess(app);
    expect(() => app.get(url, { config: { rbac } }, async () => 'x')).toThrow(/access 'voice'/);
  });
});
