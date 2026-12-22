import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type InjectOptions, type LightMyRequestResponse } from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

vi.mock('@/config', () => ({ instance: { INSTANCE_ENV: 'production' }, authConfig: { phone_countries: ['IN'] } }));
vi.mock('@/middleware/public_rate_limit', () => ({ public_rate_limit: () => async () => undefined }));
const service = vi.hoisted(() => ({ startMinorSignup: vi.fn(), confirmGuardian: vi.fn() }));
vi.mock('@/services/auth/minor_signup', () => ({ ...service, MINOR_SIGNUP_TTL_SEC: 900 }));

const { auth_minor_signup } = await import('../minor_signup');

async function inject(opts: InjectOptions): Promise<LightMyRequestResponse> {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(cookie);
  await app.register(auth_minor_signup, { prefix: '/api/v1/auth' });
  await app.ready();
  const res = await app.inject(opts);
  await app.close();
  return res;
}

const START = {
  minor: { phone: '+919800000001' },
  minor_name: 'Asha',
  minor_birth_year: new Date().getUTCFullYear() - 15,
  guardian: { phone: '+919800000002' },
  network: 'blue_dot',
  domain: 'student',
};

beforeEach(() => vi.clearAllMocks());

describe('POST /auth/minor-signup', () => {
  it('sets the httpOnly sign-up cookie on the auth path and answers shared + sent_to', async () => {
    service.startMinorSignup.mockResolvedValue({ ok: true, signupId: 'signup-1', shared: false, guardianSentTo: '+91******02' });
    const res = await inject({ method: 'POST', url: '/api/v1/auth/minor-signup', payload: START });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ shared: false, guardian_sent_to: '+91******02' });
    expect(res.cookies[0]).toMatchObject({
      name: 'minor_signup',
      value: 'signup-1',
      httpOnly: true,
      secure: true,
      path: '/api/v1/auth',
      maxAge: 900,
    });
    // The id never appears in the body.
    expect(res.body).not.toContain('signup-1');
  });

  it('answers a refusal as problem+json with its status', async () => {
    service.startMinorSignup.mockResolvedValue({ ok: false, code: 'CONTACT_HAS_ACCOUNT', message: 'm' });
    const res = await inject({ method: 'POST', url: '/api/v1/auth/minor-signup', payload: START });

    expect(res.statusCode).toBe(409);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ error: 'CONTACT_HAS_ACCOUNT' });
    expect(res.cookies).toHaveLength(0);
  });

  it('refuses a contact with both a phone and an email', async () => {
    const res = await inject({
      method: 'POST',
      url: '/api/v1/auth/minor-signup',
      payload: { ...START, minor: { phone: '+919800000001', email: 'a@b.test' } },
    });
    expect(res.statusCode).toBe(400);
    expect(service.startMinorSignup).not.toHaveBeenCalled();
  });
});

describe('POST /auth/minor-signup/guardian', () => {
  it('reads the sign-up id from the cookie and answers the login hint', async () => {
    service.confirmGuardian.mockResolvedValue({ ok: true, next: 'login', loginHint: '+919800000001' });
    const res = await inject({
      method: 'POST',
      url: '/api/v1/auth/minor-signup/guardian',
      payload: { otp: '123456' },
      headers: { cookie: 'minor_signup=signup-1' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ next: 'login', login_hint: '+919800000001' });
    expect(service.confirmGuardian).toHaveBeenCalledWith('signup-1', { otp: '123456' }, expect.anything());
  });

  it('maps GUARDIAN_ADULT_CONFIRMATION_REQUIRED to 422', async () => {
    service.confirmGuardian.mockResolvedValue({ ok: false, code: 'GUARDIAN_ADULT_CONFIRMATION_REQUIRED', message: 'm' });
    const res = await inject({ method: 'POST', url: '/api/v1/auth/minor-signup/guardian', payload: {} });
    expect(res.statusCode).toBe(422);
  });
});
