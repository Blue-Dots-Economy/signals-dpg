import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

/**
 * The "Who is using the app?" chooser. These run the real auth middleware and
 * cookie-session resolver, so CSRF, the session-only rule and the binding of
 * the chosen row are what production runs; only storage and the token check
 * are faked.
 */

const SUB = 'kc-sub-shared-phone';
const OTHER_SUB = 'kc-sub-other';
const GUARDIAN_ACCOUNT = '0190aaaa-0000-7000-8000-0000000000a1';
const OWNER_ROW = { id: '0190aaaa-0000-7000-8000-00000000000a', userId: GUARDIAN_ACCOUNT, role: 'owner', subjectContactId: null };
const KID_A = { id: '0190aaaa-0000-7000-8000-00000000000b', userId: GUARDIAN_ACCOUNT, role: 'child', subjectContactId: 'c-1' };
const KID_B = { id: '0190aaaa-0000-7000-8000-00000000000c', userId: GUARDIAN_ACCOUNT, role: 'child', subjectContactId: 'c-1' };
const FOREIGN = { id: '0190aaaa-0000-7000-8000-00000000000d', userId: 'acc-other', role: 'child', subjectContactId: 'c-9' };
const UNNAMED_SUB = 'kc-sub-unnamed';
const UNNAMED_OWNER = { id: '0190aaaa-0000-7000-8000-00000000000e', userId: 'acc-unnamed', role: 'owner', subjectContactId: null };
const ROWS_BY_SUB: Record<string, (typeof OWNER_ROW | typeof KID_A)[]> = {
  [SUB]: [OWNER_ROW, KID_A, KID_B],
  [OTHER_SUB]: [FOREIGN],
  [UNNAMED_SUB]: [UNNAMED_OWNER],
};
const LABELS: Record<string, string> = { [KID_A.id]: 'Asha', [KID_B.id]: 'Ravi', [FOREIGN.id]: 'Zoya' };

// --- session store (Redis) -----------------------------------------------
const sessions = new Map<string, Record<string, unknown>>();
let nextId = 0;
const rotateSession = vi.fn(async (id: string, patch: Record<string, unknown>) => {
  const current = sessions.get(id);
  if (!current) return null;
  nextId += 1;
  const sessionId = `sid-${nextId}`;
  const csrfToken = `csrf-${nextId}`;
  sessions.set(sessionId, { ...current, ...patch, csrfToken });
  sessions.delete(id);
  return { sessionId, csrfToken };
});
vi.mock('@/services/auth/browser_session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/auth/browser_session')>();
  return {
    safeEqual: actual.safeEqual,
    SESSION_TTL_SECONDS: 3600,
    readSession: async (id: string) => sessions.get(id) ?? null,
    updateSession: async (id: string, patch: Record<string, unknown>) => {
      const current = sessions.get(id);
      if (!current) return null;
      const next = { ...current, ...patch };
      sessions.set(id, next);
      return next;
    },
    destroySession: async (id: string) => {
      sessions.delete(id);
    },
    rotateSession: (id: string, patch: Record<string, unknown>) => rotateSession(id, patch),
  };
});
// Handover at 18 has its own tests; here a child row never comes of age.
vi.mock('@/services/auth/adult_handover', () => ({ handOverIfAdult: async () => ({ kind: 'none' }) }));
vi.mock('@api/db/secondary/redis', () => ({ redis: {} }));

// --- token check: the stored access token names its subject ---------------
vi.mock('@/utils/keycloak_token', () => ({
  verifyKeycloakToken: async (token: string) => ({ ok: true, claims: { sub: token.replace('access-', '') } }),
}));
vi.mock('@/services/auth/oidc_exchange', () => ({
  refreshTokens: vi.fn(),
  OidcExchangeError: class OidcExchangeError extends Error {},
}));

// --- the human path: the bound row's account becomes request.user ---------
const resolveHumanSession = vi.fn(async (_claims: unknown, request: { user?: unknown }, row?: { userId: string }) => {
  request.user = { id: row?.userId ?? 'new-account', email: '', name: '', role: null };
  return { ok: true };
});
// The pending-choice gates: a banned shared account is refused.
const bannedAccounts = new Set<string>();
const resolvePendingChoice = vi.fn(async (_claims: unknown, _request: unknown, userId: string) =>
  bannedAccounts.has(userId)
    ? { ok: false, failure: { status: 403, code: 'USER_BANNED', error: 'Forbidden', message: 'suspended' } }
    : { ok: true },
);
vi.mock('@api/plugins/auth/resolve_session', () => ({
  resolveHumanSession: (...a: [unknown, { user?: unknown }, { userId: string }?]) => resolveHumanSession(...a),
  resolvePendingChoice: (...a: [unknown, unknown, string]) => resolvePendingChoice(...a),
  resolveKeycloakSession: async (request: { headers: Record<string, string | undefined>; user?: unknown; service_client_id?: string }) => {
    if (request.headers.authorization !== 'Bearer service') return { ok: false, fallthrough: true };
    request.user = { id: 'svc-1' };
    request.service_client_id = 'aggregator-dpg';
    return { ok: true };
  },
  sendAuthFailure: (reply: { status(n: number): { send(b: unknown): unknown } }, f: { status: number; code: string; error: string; message: string }) =>
    reply.status(f.status).send({ code: f.code, error: f.error, message: f.message }),
  TOKEN_FAILURES: {
    TOKEN_EXPIRED: { status: 401, code: 'TOKEN_EXPIRED', error: 'Unauthorized', message: '' },
    TOKEN_INVALID: { status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized', message: '' },
    TOKEN_CLIENT_REJECTED: { status: 403, code: 'TOKEN_CLIENT_REJECTED', error: 'Forbidden', message: '' },
    KEYCLOAK_UNAVAILABLE: { status: 503, code: 'IDENTITY_PROVIDER_UNAVAILABLE', error: 'Service Unavailable', message: '' },
    KEYCLOAK_NOT_CONFIGURED: { status: 500, code: 'IDENTITY_PROVIDER_NOT_CONFIGURED', error: 'Internal Server Error', message: '' },
    FORWARDED_TOKEN_REJECTED: { status: 401, code: 'FORWARDED_TOKEN_REJECTED', error: 'Unauthorized', message: '' },
  },
}));

// --- account store ---------------------------------------------------------
vi.mock('@/services/accounts/account_store', () => ({
  findIdentitiesBySubject: async (sub: string) => ROWS_BY_SUB[sub] ?? [],
  findIdentityForSubject: async (id: string, sub: string) => (ROWS_BY_SUB[sub] ?? []).find((r) => r.id === id) ?? null,
  readIdentityLabel: async (id: string) => LABELS[id] ?? null,
  readContact: async (id: string) =>
    id === GUARDIAN_ACCOUNT
      ? { name: 'Meera', email: 'meera@example.org', phone: '+919876543210', emailVerified: true, phoneVerified: true }
      : id === 'acc-unnamed'
        ? { name: null, email: 'x@example.org', phone: null, emailVerified: true, phoneVerified: false }
        : null,
  findAccountById: async () => null,
}));

const { auth_identities } = await import('../identities.js');
const { apiConfig } = await import('@/config');

async function buildApp() {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(cookie);
  await app.register(auth_identities, { prefix: '/auth' });
  await app.ready();
  return app;
}

/** A browser session for `sub`, optionally already bound to a row. */
function openSession(sub: string, identityId?: string): { sid: string; csrf: string } {
  nextId += 1;
  const sid = `sid-${nextId}`;
  const csrf = `csrf-${nextId}`;
  sessions.set(sid, {
    accessToken: `access-${sub}`,
    refreshToken: 'r',
    accessTokenExp: Date.now() + 5 * 60_000,
    refreshTokenExp: Date.now() + 60 * 60_000,
    csrfToken: csrf,
    appOrigin: 'http://localhost:3000',
    createdAt: Date.now(),
    ...(identityId ? { identityId } : {}),
  });
  return { sid, csrf };
}

const list = async (app: Awaited<ReturnType<typeof buildApp>>, sid: string) =>
  app.inject({ method: 'GET', url: '/auth/identities', cookies: { sid } });

const select = async (
  app: Awaited<ReturnType<typeof buildApp>>,
  s: { sid: string; csrf: string },
  identityId: string,
  csrf: string | null = s.csrf,
) =>
  app.inject({
    method: 'POST',
    url: '/auth/identities/select',
    cookies: { sid: s.sid },
    headers: csrf === null ? {} : { 'x-csrf-token': csrf },
    payload: { identity_id: identityId },
  });

function newSid(res: { cookies: { name: string; value: string }[] }): string {
  const c = res.cookies.find((x) => x.name === 'sid');
  if (!c) throw new Error('no sid cookie set');
  return c.value;
}

beforeEach(() => {
  apiConfig.minor_sessions_enabled = true;
  sessions.clear();
  rotateSession.mockClear();
  resolveHumanSession.mockClear();
  resolvePendingChoice.mockClear();
  bannedAccounts.clear();
});

describe('GET /auth/identities', () => {
  it('lists the guardian and each sibling, and nothing from another subject', async () => {
    const app = await buildApp();
    const { sid } = openSession(SUB);

    const res = await list(app, sid);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      identities: [
        { identity_id: OWNER_ROW.id, kind: 'guardian', label: 'Meera' },
        { identity_id: KID_A.id, kind: 'child', label: 'Asha' },
        { identity_id: KID_B.id, kind: 'child', label: 'Ravi' },
      ],
    });
    expect(res.body).not.toContain(FOREIGN.id);
    await app.close();
  });

  it('a banned guardian with sibling rows is refused before any name is listed', async () => {
    bannedAccounts.add(GUARDIAN_ACCOUNT);
    const app = await buildApp();

    const res = await list(app, openSession(SUB).sid);

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('USER_BANNED');
    expect(res.body).not.toContain('Asha');
    expect(resolvePendingChoice).toHaveBeenCalledWith(expect.anything(), expect.anything(), GUARDIAN_ACCOUNT);
  });

  it('labels are names, never contact values', async () => {
    const app = await buildApp();
    const res = await list(app, openSession(SUB).sid);

    expect(res.body).not.toContain('meera@example.org');
    expect(res.body).not.toContain('+919876543210');
    expect(res.body).not.toContain('c-1');
    await app.close();
  });

  it('labels the guardian "Parent or guardian" when the account has no name', async () => {
    const app = await buildApp();
    const res = await list(app, openSession(UNNAMED_SUB).sid);

    expect(res.json()).toEqual({
      identities: [{ identity_id: UNNAMED_OWNER.id, kind: 'guardian', label: 'Parent or guardian' }],
    });
    await app.close();
  });

  it('answers while bound to a child', async () => {
    const app = await buildApp();
    const res = await list(app, openSession(SUB, KID_A.id).sid);

    expect(res.statusCode).toBe(200);
    expect(res.json().identities).toHaveLength(3);
    await app.close();
  });
});

describe('with MINOR_SESSIONS_ENABLED off', () => {
  it('the chooser lists only the guardian', async () => {
    apiConfig.minor_sessions_enabled = false;
    const app = await buildApp();

    const res = await list(app, openSession(SUB).sid);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ identities: [{ identity_id: OWNER_ROW.id, kind: 'guardian', label: 'Meera' }] });
    expect(res.body).not.toContain('Asha');
    await app.close();
  });

  it('selecting a child row is refused 403 MINOR_SESSIONS_DISABLED and the session stays the guardian\'s', async () => {
    apiConfig.minor_sessions_enabled = false;
    const app = await buildApp();
    const s = openSession(SUB);

    const res = await select(app, s, KID_A.id);

    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('MINOR_SESSIONS_DISABLED');
    expect(rotateSession).not.toHaveBeenCalled();
    // With child rows out of the way the session binds the guardian on its own.
    expect(sessions.get(s.sid)?.identityId).toBe(OWNER_ROW.id);
    await app.close();
  });

  it('selecting the guardian still works', async () => {
    apiConfig.minor_sessions_enabled = false;
    const app = await buildApp();

    const res = await select(app, openSession(SUB), OWNER_ROW.id);

    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('POST /auth/identities/select', () => {
  it("select of another subject's row is 404", async () => {
    const app = await buildApp();
    const s = openSession(SUB);

    const res = await select(app, s, FOREIGN.id);

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('IDENTITY_NOT_FOUND');
    expect(rotateSession).not.toHaveBeenCalled();
    expect(sessions.get(s.sid)?.identityId).toBeUndefined();
    await app.close();
  });

  it('select rotates sid and csrf', async () => {
    const app = await buildApp();
    const s = openSession(SUB);

    const res = await select(app, s, KID_A.id);

    expect(res.statusCode).toBe(200);
    const sid = newSid(res);
    expect(sid).not.toBe(s.sid);
    expect(res.json()).toEqual({ identity_id: KID_A.id, csrf_token: sessions.get(sid)?.csrfToken });
    expect(res.json().csrf_token).not.toBe(s.csrf);
    expect(sessions.has(s.sid)).toBe(false);
    expect(sessions.get(sid)?.identityId).toBe(KID_A.id);
    await app.close();
  });

  it('switching child to guardian to sibling needs no OTP', async () => {
    const app = await buildApp();
    let s = openSession(SUB);

    for (const row of [KID_A, OWNER_ROW, KID_B]) {
      const res = await select(app, s, row.id);
      expect(res.statusCode).toBe(200);
      s = { sid: newSid(res), csrf: res.json().csrf_token };
      expect(sessions.get(s.sid)?.identityId).toBe(row.id);
    }
    await app.close();
  });

  it('select without csrf is 403', async () => {
    const app = await buildApp();
    const s = openSession(SUB);

    const res = await select(app, s, KID_A.id, null);

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('CSRF_TOKEN_INVALID');
    expect(rotateSession).not.toHaveBeenCalled();
    await app.close();
  });

  it('a body naming an identity never scopes another route', async () => {
    // The choice lives in the server-side session: only this route writes it.
    const app = await buildApp();
    const s = openSession(SUB);

    await select(app, s, KID_A.id, 'wrong');

    expect(sessions.get(s.sid)?.identityId).toBeUndefined();
    await app.close();
  });
});

describe('channels', () => {
  it('forwarded or service caller is refused', async () => {
    const app = await buildApp();

    const get = await app.inject({ method: 'GET', url: '/auth/identities', headers: { authorization: 'Bearer service' } });
    const post = await app.inject({
      method: 'POST',
      url: '/auth/identities/select',
      headers: { authorization: 'Bearer service' },
      payload: { identity_id: KID_A.id },
    });

    for (const res of [get, post]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('SESSION_ONLY');
    }
    expect(rotateSession).not.toHaveBeenCalled();
    await app.close();
  });
});
