import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * The cookie auth channel that replaced the browser's bearer token
 * (AUTH-VULN-03/04).
 *
 * A cookie is attached by the browser automatically, which is the one way it is
 * WEAKER than the `Authorization` header it replaced — so the CSRF half of this
 * module is not a nicety, it is what makes the trade sound. Most of what is
 * pinned here is that check and the refresh path around it.
 */

// browser_session.ts is partially real (for safeEqual), which pulls in the
// redis client; stub it so importing the module does not need a server.
vi.mock('@api/db/secondary/redis', () => ({ redis: {} }));

// Controllable rather than inherited from the ambient env: the provider gate is
// one of the behaviours under test, and a suite that silently depended on
// whatever AUTH_PROVIDER happened to be set would assert nothing about it.
const mockAuthConfig = { keycloak_enabled: true };
const mockApiConfig = { minor_sessions_enabled: true };
vi.mock('@/config', () => ({ authConfig: mockAuthConfig, apiConfig: mockApiConfig }));

const readSession = vi.fn();
const updateSession = vi.fn();
const destroySession = vi.fn();
vi.mock('@/services/auth/browser_session', async () => {
  const actual = await vi.importActual<typeof import('../../../src/services/auth/browser_session')>(
    '../../../src/services/auth/browser_session',
  );
  return {
    readSession: (...a: unknown[]) => readSession(...a),
    updateSession: (...a: unknown[]) => updateSession(...a),
    destroySession: (...a: unknown[]) => destroySession(...a),
    // Real constant-time compare: stubbing the CSRF comparison would leave the
    // check asserted against a mock's idea of equality.
    safeEqual: actual.safeEqual,
  };
});

const refreshTokens = vi.fn();
vi.mock('@/services/auth/oidc_exchange', () => ({
  refreshTokens: (...a: unknown[]) => refreshTokens(...a),
  // Mirrors the real class: the caller branches on `isGrantRejected`, so a
  // stub without it would make every failure look transient.
  OidcExchangeError: class OidcExchangeError extends Error {
    status?: number;
    constructor(message: string, status?: number) { super(message); this.status = status; }
    get isGrantRejected() { return this.status === 400 || this.status === 401; }
  },
}));

const verifyKeycloakToken = vi.fn();
vi.mock('@/utils/keycloak_token', () => ({
  verifyKeycloakToken: (...a: unknown[]) => verifyKeycloakToken(...a),
}));

const findIdentitiesBySubject = vi.fn();
const findIdentityForSubject = vi.fn();
vi.mock('@/services/accounts/account_store', () => ({
  findIdentitiesBySubject: (...a: unknown[]) => findIdentitiesBySubject(...a),
  findIdentityForSubject: (...a: unknown[]) => findIdentityForSubject(...a),
}));

const handOverIfAdult = vi.fn();
vi.mock('@/services/auth/adult_handover', () => ({
  handOverIfAdult: (...a: unknown[]) => handOverIfAdult(...a),
}));

const resolveHumanSession = vi.fn();
const resolvePendingChoice = vi.fn();
vi.mock('../resolve_session', () => ({
  resolveHumanSession: (...a: unknown[]) => resolveHumanSession(...a),
  resolvePendingChoice: (...a: unknown[]) => resolvePendingChoice(...a),
  // Real shape: the cookie path maps outage codes exactly as the bearer path
  // does, so a stub with different statuses would hide a divergence.
  TOKEN_FAILURES: {
    TOKEN_EXPIRED: { status: 401, code: 'TOKEN_EXPIRED', error: 'Unauthorized', message: '' },
    TOKEN_INVALID: { status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized', message: '' },
    TOKEN_CLIENT_REJECTED: { status: 403, code: 'TOKEN_CLIENT_REJECTED', error: 'Forbidden', message: '' },
    KEYCLOAK_UNAVAILABLE: { status: 503, code: 'IDENTITY_PROVIDER_UNAVAILABLE', error: 'Service Unavailable', message: '' },
    KEYCLOAK_NOT_CONFIGURED: { status: 500, code: 'IDENTITY_PROVIDER_NOT_CONFIGURED', error: 'Internal Server Error', message: '' },
  },
}));

const { resolveBrowserSession, SESSION_COOKIE, clearSessionCookie } = await import(
  '../resolve_browser_session.js'
);

const MINUTE = 60 * 1000;

const storedSession = (over: Record<string, unknown> = {}) => ({
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  accessTokenExp: Date.now() + 5 * MINUTE,
  refreshTokenExp: Date.now() + 30 * MINUTE,
  csrfToken: 'the-csrf-token',
  appOrigin: 'http://localhost:3000',
  createdAt: Date.now(),
  ...over,
});

const makeRequest = (
  over: { cookie?: string; method?: string; csrf?: string } = {},
): FastifyRequest =>
  ({
    method: over.method ?? 'GET',
    url: '/api/v1/item',
    cookies: over.cookie === undefined ? {} : { [SESSION_COOKIE]: over.cookie },
    headers: over.csrf === undefined ? {} : { 'x-csrf-token': over.csrf },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  }) as unknown as FastifyRequest;

const makeReply = () => ({ clearCookie: vi.fn() }) as unknown as FastifyReply;

beforeEach(() => {
  vi.clearAllMocks();
  mockAuthConfig.keycloak_enabled = true;
  readSession.mockResolvedValue(storedSession());
  verifyKeycloakToken.mockResolvedValue({ ok: true, claims: { sub: 'user-1' } });
  resolveHumanSession.mockResolvedValue({ ok: true });
  updateSession.mockImplementation(async (_id, patch) => ({ ...storedSession(), ...patch }));
  findIdentitiesBySubject.mockResolvedValue([]);
  findIdentityForSubject.mockResolvedValue(null);
  resolvePendingChoice.mockResolvedValue({ ok: true });
  handOverIfAdult.mockResolvedValue({ kind: 'none' });
});

describe('no cookie', () => {
  it('falls through so the service and anonymous paths still work', async () => {
    // Not an error: a request with no session is a service call or an
    // anonymous browse, and failing it here would break both.
    const result = await resolveBrowserSession(makeRequest(), makeReply());

    expect(result).toEqual({ ok: false, fallthrough: true });
    expect(readSession).not.toHaveBeenCalled();
  });
});

describe('cookie present but no session behind it', () => {
  it('clears the cookie and falls through, rather than locking the browser out', async () => {
    /**
     * Fallthrough, not 401. `sid` is a generic name and the clear here is
     * host-only, so a `sid` set by something else on a PARENT domain cannot be
     * removed by it. Answering 401 would re-reject that cookie on every request
     * and lock the user out permanently with nothing they could do. Falling
     * through lets the other channels answer; an unauthenticated request still
     * ends in the usual 401 from there.
     */
    readSession.mockResolvedValue(null);
    const reply = makeReply();

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), reply);

    expect(result).toEqual({ ok: false, fallthrough: true });
    expect(reply.clearCookie).toHaveBeenCalled();
  });
});

describe('provider gate', () => {
  it('is dormant under betterauth, even with a session cookie present', async () => {
    /**
     * `AUTH_PROVIDER=betterauth` is the stated rollback path, and the realistic
     * rollback flips one env var while KEYCLOAK_* stays configured. Without
     * this gate a `sid` row surviving the flip resolved all the way through
     * Keycloak provisioning on an instance where every Keycloak path is
     * supposed to be off.
     */
    mockAuthConfig.keycloak_enabled = false;

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(result).toEqual({ ok: false, fallthrough: true });
    expect(readSession).not.toHaveBeenCalled();
    expect(resolveHumanSession).not.toHaveBeenCalled();
  });
});

describe('appOrigin', () => {
  it('is NOT compared against the request — isolation comes from the host-only cookie', async () => {
    /**
     * Pinning today's contract rather than asserting a guard that does not
     * exist. `appOrigin` is stored for the logout redirect and read only there;
     * cross-portal isolation is a property of the cookie being host-only, not
     * of a server-side check.
     *
     * Enforcing it here would BREAK the split-origin deployments this flow
     * already supports — locally the UI is :3000 and the API :2742, so
     * `appOrigin` never equals the request origin. If that ever changes, this
     * test should fail and be rewritten deliberately, not quietly deleted.
     */
    readSession.mockResolvedValue(storedSession({ appOrigin: 'https://a-different-portal.test' }));

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(result).toEqual({ ok: true });
  });
});

describe('CSRF double-submit', () => {
  it('lets safe methods through without a token', async () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const result = await resolveBrowserSession(
        makeRequest({ cookie: 'sid-1', method }),
        makeReply(),
      );
      expect(result).toEqual({ ok: true });
    }
  });

  it('accepts a state-changing request that echoes the session token', async () => {
    const result = await resolveBrowserSession(
      makeRequest({ cookie: 'sid-1', method: 'POST', csrf: 'the-csrf-token' }),
      makeReply(),
    );

    expect(result).toEqual({ ok: true });
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'refuses a %s with no CSRF token — the cross-site form case',
    async (method) => {
      // A cross-site page can cause the cookie to be sent, but cannot read
      // GET /auth/session to learn the token, so it cannot supply this header.
      const result = await resolveBrowserSession(
        makeRequest({ cookie: 'sid-1', method }),
        makeReply(),
      );

      expect(result).toMatchObject({
        ok: false,
        failure: { status: 403, code: 'CSRF_TOKEN_INVALID' },
      });
    },
  );

  it('refuses a mismatched or empty token', async () => {
    for (const csrf of ['wrong-token', '']) {
      const result = await resolveBrowserSession(
        makeRequest({ cookie: 'sid-1', method: 'POST', csrf }),
        makeReply(),
      );
      expect(result).toMatchObject({ ok: false, failure: { code: 'CSRF_TOKEN_INVALID' } });
    }
  });

  it('does not verify the token or resolve a user on a CSRF failure', async () => {
    await resolveBrowserSession(
      makeRequest({ cookie: 'sid-1', method: 'POST' }),
      makeReply(),
    );

    expect(verifyKeycloakToken).not.toHaveBeenCalled();
    expect(resolveHumanSession).not.toHaveBeenCalled();
  });

  it('does not clear the cookie on a CSRF failure', async () => {
    // The session is fine; it is this request that is not. Logging the user out
    // would let any cross-site page sign them out at will.
    const reply = makeReply();

    await resolveBrowserSession(makeRequest({ cookie: 'sid-1', method: 'POST' }), reply);

    expect(reply.clearCookie).not.toHaveBeenCalled();
  });
});

describe('access-token refresh', () => {
  it('uses the stored token while it has life left', async () => {
    await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(refreshTokens).not.toHaveBeenCalled();
    expect(verifyKeycloakToken).toHaveBeenCalledWith('access-token');
  });

  it('refreshes slightly BEFORE expiry rather than waiting for a 401', async () => {
    // Refreshing only on expiry means a request that started valid can arrive
    // at Keycloak expired; the early window is what avoids that.
    readSession.mockResolvedValue(storedSession({ accessTokenExp: Date.now() + 5_000 }));
    refreshTokens.mockResolvedValue({
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      accessTokenExp: Date.now() + 5 * MINUTE,
      refreshTokenExp: Date.now() + 30 * MINUTE,
    });

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(refreshTokens).toHaveBeenCalledWith('refresh-token');
    expect(result).toEqual({ ok: true });
    expect(verifyKeycloakToken).toHaveBeenCalledWith('fresh-access');
  });

  it('stores the ROTATED refresh token, not just the new access token', async () => {
    // Keycloak rotates refresh tokens; keeping the old one would work once and
    // then log the user out at the next refresh.
    readSession.mockResolvedValue(storedSession({ accessTokenExp: Date.now() - 1 }));
    refreshTokens.mockResolvedValue({
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      accessTokenExp: Date.now() + 5 * MINUTE,
      refreshTokenExp: Date.now() + 30 * MINUTE,
    });

    await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(updateSession).toHaveBeenCalledWith(
      'sid-1',
      expect.objectContaining({ accessToken: 'fresh-access', refreshToken: 'fresh-refresh' }),
    );
  });

  it('ends the session when the GRANT is rejected', async () => {
    const { OidcExchangeError } = await import('@/services/auth/oidc_exchange');
    readSession.mockResolvedValue(storedSession({ accessTokenExp: Date.now() - 1 }));
    refreshTokens.mockRejectedValue(new OidcExchangeError('invalid_grant', 400));
    const reply = makeReply();

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), reply);

    expect(result).toMatchObject({ ok: false, failure: { status: 401 } });
    expect(destroySession).toHaveBeenCalledWith('sid-1');
    expect(reply.clearCookie).toHaveBeenCalled();
  });

  it('KEEPS the session when Keycloak is merely unwell', async () => {
    // A 5xx or a 10s timeout is not a verdict about the grant. Ending the
    // session here turns a brief outage into a forced re-login for everyone
    // mid-session; the request fails, the session lives.
    const { OidcExchangeError } = await import('@/services/auth/oidc_exchange');
    for (const err of [new OidcExchangeError('token endpoint returned 502', 502), new Error('timeout')]) {
      vi.clearAllMocks();
      readSession.mockResolvedValue(storedSession({ accessTokenExp: Date.now() - 1 }));
      refreshTokens.mockRejectedValue(err);
      const reply = makeReply();

      const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), reply);

      expect(result).toMatchObject({ ok: false, failure: { status: 503 } });
      expect(destroySession).not.toHaveBeenCalled();
      expect(reply.clearCookie).not.toHaveBeenCalled();
    }
  });

  it('recovers when another worker rotated the token first', async () => {
    // Two pods refreshing the same session look identical to a spent grant
    // from here. Re-reading before destroying turns that race into a success.
    const { OidcExchangeError } = await import('@/services/auth/oidc_exchange');
    readSession
      .mockResolvedValueOnce(storedSession({ accessTokenExp: Date.now() - 1 }))
      .mockResolvedValueOnce(storedSession({ accessToken: 'rotated-by-someone-else' }));
    refreshTokens.mockRejectedValue(new OidcExchangeError('invalid_grant', 400));

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(result).toEqual({ ok: true });
    expect(destroySession).not.toHaveBeenCalled();
    expect(verifyKeycloakToken).toHaveBeenCalledWith('rotated-by-someone-else');
  });

  it('refuses when the session vanished mid-refresh', async () => {
    // A concurrent logout: the refreshed tokens have nowhere to live, so the
    // request must not proceed on them.
    readSession.mockResolvedValue(storedSession({ accessTokenExp: Date.now() - 1 }));
    refreshTokens.mockResolvedValue({
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      accessTokenExp: Date.now() + 5 * MINUTE,
      refreshTokenExp: Date.now() + 30 * MINUTE,
    });
    updateSession.mockResolvedValue(null);

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(result).toMatchObject({ ok: false, failure: { status: 401 } });
  });
});

describe('token verification', () => {
  it('destroys the session when the API will not accept its token', async () => {
    // Otherwise the browser loops: a cookie it cannot use, re-sent forever.
    verifyKeycloakToken.mockResolvedValue({ ok: false, code: 'TOKEN_INVALID' });
    const reply = makeReply();

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), reply);

    expect(result).toMatchObject({ ok: false, failure: { status: 401 } });
    expect(destroySession).toHaveBeenCalledWith('sid-1');
    expect(reply.clearCookie).toHaveBeenCalled();
  });

  it('does NOT destroy the session when the JWKS is unreachable', async () => {
    // The bearer path maps this to 503 precisely so an outage does not tell
    // every user their session died. A 30-second Keycloak restart must not
    // delete every browser's session row.
    verifyKeycloakToken.mockResolvedValue({ ok: false, code: 'KEYCLOAK_UNAVAILABLE' });
    const reply = makeReply();

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), reply);

    expect(result).toMatchObject({ ok: false, failure: { status: 503 } });
    expect(destroySession).not.toHaveBeenCalled();
    expect(reply.clearCookie).not.toHaveBeenCalled();
  });

  it('hands the verified claims to the same human path a bearer token used to take', async () => {
    // The gates in resolveHumanSession (client allowlist, realm role,
    // provisioning) still apply — only how the token arrived has changed.
    const request = makeRequest({ cookie: 'sid-1' });

    await resolveBrowserSession(request, makeReply());

    expect(resolveHumanSession).toHaveBeenCalledWith({ sub: 'user-1' }, request, undefined);
  });

  it('propagates a refusal from the human path unchanged', async () => {
    resolveHumanSession.mockResolvedValue({
      ok: false,
      failure: { status: 403, code: 'USER_BANNED', error: 'Forbidden', message: 'Account suspended' },
    });

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(result).toMatchObject({ ok: false, failure: { code: 'USER_BANNED' } });
  });
});

describe('identity binding', () => {
  const OWNER = { id: '0190aaaa-0000-7000-8000-00000000000a', userId: 'acc-1', role: 'owner', subjectContactId: null };
  const KID_A = { id: '0190aaaa-0000-7000-8000-00000000000b', userId: 'acc-1', role: 'child', subjectContactId: 'c-1' };
  const KID_B = { id: '0190aaaa-0000-7000-8000-00000000000c', userId: 'acc-1', role: 'child', subjectContactId: 'c-1' };

  it('binds the only row and persists identityId', async () => {
    findIdentitiesBySubject.mockResolvedValue([OWNER]);
    const request = makeRequest({ cookie: 'sid-1' });

    const result = await resolveBrowserSession(request, makeReply());

    expect(result).toEqual({ ok: true });
    expect(findIdentitiesBySubject).toHaveBeenCalledWith('user-1');
    expect(updateSession).toHaveBeenCalledWith('sid-1', { identityId: OWNER.id });
    expect(resolveHumanSession).toHaveBeenCalledWith({ sub: 'user-1' }, request, OWNER);
    expect(request.subject_scope).toBeUndefined();
  });

  it('a bound child row sets subject_scope from the session, not from the request', async () => {
    readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
    findIdentityForSubject.mockResolvedValue(KID_A);
    const request = makeRequest({ cookie: 'sid-1' });

    const result = await resolveBrowserSession(request, makeReply());

    expect(result).toEqual({ ok: true });
    expect(findIdentityForSubject).toHaveBeenCalledWith(KID_A.id, 'user-1');
    expect(findIdentitiesBySubject).not.toHaveBeenCalled();
    expect(resolveHumanSession).toHaveBeenCalledWith({ sub: 'user-1' }, request, KID_A);
    expect(request.subject_scope).toEqual({ identity_id: KID_A.id });
  });

  describe('handover at 18 (#1110)', () => {
    const ADULT = { id: '0190aaaa-0000-7000-8000-00000000000d', userId: 'user-1', role: 'owner', subjectContactId: null };

    it('a handed-over child session moves to the new owner row and runs unscoped', async () => {
      readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
      findIdentityForSubject.mockResolvedValue(KID_A);
      handOverIfAdult.mockResolvedValue({ kind: 'handed_over', row: ADULT, guardianId: 'acc-1', profiles: [] });
      const request = makeRequest({ cookie: 'sid-1' });

      const result = await resolveBrowserSession(request, makeReply());

      expect(result).toEqual({ ok: true });
      expect(handOverIfAdult).toHaveBeenCalledWith(KID_A, 'user-1', request.log);
      expect(updateSession).toHaveBeenCalledWith('sid-1', { identityId: ADULT.id });
      expect(resolveHumanSession).toHaveBeenCalledWith({ sub: 'user-1' }, request, ADULT);
      expect(request.subject_scope).toBeUndefined();
    });

    it("a child's first sign-in is bound, then handed over", async () => {
      findIdentitiesBySubject.mockResolvedValue([KID_A]);
      handOverIfAdult.mockResolvedValue({ kind: 'handed_over', row: ADULT, guardianId: 'acc-1', profiles: [] });
      const request = makeRequest({ cookie: 'sid-1' });

      await resolveBrowserSession(request, makeReply());

      expect(updateSession).toHaveBeenNthCalledWith(1, 'sid-1', { identityId: KID_A.id });
      expect(updateSession).toHaveBeenNthCalledWith(2, 'sid-1', { identityId: ADULT.id });
      expect(resolveHumanSession).toHaveBeenCalledWith({ sub: 'user-1' }, request, ADULT);
    });

    it('a child still under age stays scoped', async () => {
      readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
      findIdentityForSubject.mockResolvedValue(KID_A);
      handOverIfAdult.mockResolvedValue({ kind: 'none' });
      const request = makeRequest({ cookie: 'sid-1' });

      await resolveBrowserSession(request, makeReply());

      expect(request.subject_scope).toEqual({ identity_id: KID_A.id });
      expect(updateSession).not.toHaveBeenCalled();
    });

    it('a request that lost the handover race binds the new owner row, not the deleted child row', async () => {
      readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
      findIdentityForSubject.mockResolvedValue(KID_A);
      handOverIfAdult.mockResolvedValue({ kind: 'gone' });
      findIdentitiesBySubject.mockResolvedValue([ADULT]);
      const request = makeRequest({ cookie: 'sid-1' });

      const result = await resolveBrowserSession(request, makeReply());

      expect(result).toEqual({ ok: true });
      expect(findIdentitiesBySubject).toHaveBeenCalledWith('user-1');
      expect(updateSession).toHaveBeenCalledWith('sid-1', { identityId: ADULT.id });
      expect(resolveHumanSession).toHaveBeenCalledWith({ sub: 'user-1' }, request, ADULT);
      expect(request.subject_scope).toBeUndefined();
    });

    it('a request that lost the race with no owner row to bind is refused', async () => {
      readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
      findIdentityForSubject.mockResolvedValue(KID_A);
      handOverIfAdult.mockResolvedValue({ kind: 'gone' });
      findIdentitiesBySubject.mockResolvedValue([]);

      const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

      expect(result).toMatchObject({ ok: false, failure: { status: 401, code: 'SESSION_IDENTITY_GONE' } });
      expect(resolveHumanSession).not.toHaveBeenCalled();
    });

    it('an owner row is never checked', async () => {
      findIdentitiesBySubject.mockResolvedValue([OWNER]);

      await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

      expect(handOverIfAdult).not.toHaveBeenCalled();
    });

    it('a failed handover fails the request like a failed identity lookup', async () => {
      readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
      findIdentityForSubject.mockResolvedValue(KID_A);
      handOverIfAdult.mockRejectedValue(new Error('db down'));

      const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

      expect(result).toMatchObject({ ok: false });
      expect(resolveHumanSession).not.toHaveBeenCalled();
    });
  });

  it('does not set subject_scope when the human path refuses', async () => {
    readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
    findIdentityForSubject.mockResolvedValue(KID_A);
    resolveHumanSession.mockResolvedValue({
      ok: false,
      failure: { status: 403, code: 'USER_BANNED', error: 'Forbidden', message: '' },
    });
    const request = makeRequest({ cookie: 'sid-1' });

    await resolveBrowserSession(request, makeReply());

    expect(request.subject_scope).toBeUndefined();
  });

  it('three rows (guardian plus two siblings) leave the session unbound', async () => {
    findIdentitiesBySubject.mockResolvedValue([OWNER, KID_A, KID_B]);
    const request = makeRequest({ cookie: 'sid-1' });

    const result = await resolveBrowserSession(request, makeReply());

    expect(result).toEqual({ ok: true });
    expect(request.identity_choice_pending).toBe(true);
    expect(request.subject_scope).toBeUndefined();
    expect(resolveHumanSession).not.toHaveBeenCalled();
    expect(resolvePendingChoice).toHaveBeenCalledWith({ sub: 'user-1' }, request, 'acc-1');
    expect(updateSession).not.toHaveBeenCalledWith('sid-1', expect.objectContaining({ identityId: expect.anything() }));
  });

  it('a session waiting for a choice is refused when the shared account fails a sign-in gate', async () => {
    findIdentitiesBySubject.mockResolvedValue([OWNER, KID_A, KID_B]);
    const failure = { status: 403, code: 'USER_BANNED', error: 'Forbidden', message: '' };
    resolvePendingChoice.mockResolvedValue({ ok: false, failure });
    const request = makeRequest({ cookie: 'sid-1' });

    const result = await resolveBrowserSession(request, makeReply());

    expect(result).toEqual({ ok: false, failure });
    expect(request.identity_choice_pending).toBeUndefined();
  });

  it('rows of one sign-in that name different accounts fail closed', async () => {
    findIdentitiesBySubject.mockResolvedValue([OWNER, { ...KID_A, userId: 'acc-2' }]);

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(result).toMatchObject({ ok: false, failure: { status: 500 } });
    expect(resolvePendingChoice).not.toHaveBeenCalled();
  });

  it('no row yet goes to the human path unbound, so first sign-in still creates the account', async () => {
    const request = makeRequest({ cookie: 'sid-1' });

    await resolveBrowserSession(request, makeReply());

    expect(resolveHumanSession).toHaveBeenCalledWith({ sub: 'user-1' }, request, undefined);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('a deleted bound row ends the session', async () => {
    readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
    findIdentityForSubject.mockResolvedValue(null);
    const reply = makeReply();

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), reply);

    expect(result).toMatchObject({ ok: false, failure: { status: 401, code: 'SESSION_IDENTITY_GONE' } });
    expect(destroySession).toHaveBeenCalledWith('sid-1');
    expect(reply.clearCookie).toHaveBeenCalledWith(SESSION_COOKIE, { path: '/' });
    expect(resolveHumanSession).not.toHaveBeenCalled();
  });

  it('an identityId from another subject is refused', async () => {
    // The lookup is keyed on the verified sub, so another subject's row reads as missing.
    readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
    verifyKeycloakToken.mockResolvedValue({ ok: true, claims: { sub: 'someone-else' } });
    findIdentityForSubject.mockImplementation(async (id: string, sub: string) =>
      id === KID_A.id && sub === 'user-1' ? KID_A : null,
    );

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(findIdentityForSubject).toHaveBeenCalledWith(KID_A.id, 'someone-else');
    expect(result).toMatchObject({ ok: false, failure: { code: 'SESSION_IDENTITY_GONE' } });
    expect(destroySession).toHaveBeenCalledWith('sid-1');
  });

  describe('with MINOR_SESSIONS_ENABLED turned off while child rows exist', () => {
    beforeEach(() => {
      mockApiConfig.minor_sessions_enabled = false;
    });
    afterEach(() => {
      mockApiConfig.minor_sessions_enabled = true;
    });

    it('an existing child session is refused 403 MINOR_SESSIONS_DISABLED and kept', async () => {
      readSession.mockResolvedValue(storedSession({ identityId: KID_A.id }));
      findIdentityForSubject.mockResolvedValue(KID_A);
      const request = makeRequest({ cookie: 'sid-1' });

      const result = await resolveBrowserSession(request, makeReply());

      expect(result).toMatchObject({ ok: false, failure: { status: 403, code: 'MINOR_SESSIONS_DISABLED' } });
      expect(resolveHumanSession).not.toHaveBeenCalled();
      expect(request.subject_scope).toBeUndefined();
      expect(destroySession).not.toHaveBeenCalled();
    });

    it("a child's own sign-in (one child row) is refused", async () => {
      findIdentitiesBySubject.mockResolvedValue([{ ...KID_A, userId: 'acc-1' }]);
      const request = makeRequest({ cookie: 'sid-1' });

      const result = await resolveBrowserSession(request, makeReply());

      expect(result).toMatchObject({ ok: false, failure: { status: 403, code: 'MINOR_SESSIONS_DISABLED' } });
      expect(resolveHumanSession).not.toHaveBeenCalled();
      expect(updateSession).not.toHaveBeenCalled();
    });

    it('the guardian on a shared phone binds the owner row with no chooser', async () => {
      findIdentitiesBySubject.mockResolvedValue([OWNER, KID_A, KID_B]);
      const request = makeRequest({ cookie: 'sid-1' });

      const result = await resolveBrowserSession(request, makeReply());

      expect(result).toEqual({ ok: true });
      expect(request.identity_choice_pending).toBeUndefined();
      expect(resolvePendingChoice).not.toHaveBeenCalled();
      expect(updateSession).toHaveBeenCalledWith('sid-1', { identityId: OWNER.id });
      expect(resolveHumanSession).toHaveBeenCalledWith({ sub: 'user-1' }, request, OWNER);
      expect(request.subject_scope).toBeUndefined();
    });
  });

  it('a failed identity lookup is a 500 and keeps the session', async () => {
    findIdentitiesBySubject.mockRejectedValue(new Error('db down'));

    const result = await resolveBrowserSession(makeRequest({ cookie: 'sid-1' }), makeReply());

    expect(result).toMatchObject({ ok: false, failure: { status: 500 } });
    expect(destroySession).not.toHaveBeenCalled();
  });
});

describe('clearSessionCookie', () => {
  it('clears at the root path, matching where the cookie was set', () => {
    // A mismatched path silently clears nothing, leaving the browser to keep
    // sending a session it has been told to forget.
    const reply = makeReply();

    clearSessionCookie(reply);

    expect(reply.clearCookie).toHaveBeenCalledWith(SESSION_COOKIE, { path: '/' });
  });
});
