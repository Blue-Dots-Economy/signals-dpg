import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';

/**
 * The AUTH_PROVIDER routing contract (design §7).
 *
 * The load-bearing assertion in here is the `betterauth` block: Build 1 is only
 * safe to merge if, under the default flag, the Keycloak path is never entered
 * and better-auth behaves exactly as it does today.
 */

const mockAuthConfig = {
  provider: 'betterauth' as 'betterauth' | 'keycloak',
  keycloak_enabled: false,
  betterauth_enabled: true,
};

const mockKeycloakConfig = {
  session_client_ids: ['signals-ui'],
  service_client_ids: ['aggregator-dpg', 'voice-dpg'],
  required_realm_roles: ['signals_participant', 'signals_admin'],
  forwarded_clients: [] as { user_client_id: string; service_client_id: string }[],
};

vi.mock('../../../src/config', () => ({
  authConfig: mockAuthConfig,
  keycloakConfig: mockKeycloakConfig,
}));

const looksLikeKeycloakToken = vi.fn<(token: string) => boolean>(() => true);
const verifyKeycloakToken = vi.fn();
const isServiceAccountToken = vi.fn<(claims: unknown) => boolean>(() => false);

vi.mock('../../../src/utils/keycloak_token', async () => {
  // extractBearerToken is pure header parsing with its own coverage; keep the
  // real one so this suite exercises the actual header handling.
  const actual = await vi.importActual<
    typeof import('../../../src/utils/keycloak_token')
  >('../../../src/utils/keycloak_token');
  return {
    extractBearerToken: actual.extractBearerToken,
    looksLikeKeycloakToken: (token: string) => looksLikeKeycloakToken(token),
    verifyKeycloakToken: (token: string) => verifyKeycloakToken(token),
    isServiceAccountToken: (claims: unknown) => isServiceAccountToken(claims),
    // Real: reads `forwarded_clients` off the mocked config above.
    forwardedClient: actual.forwardedClient,
    grantIsWildcard: actual.grantIsWildcard,
    // §5.1 acting-org grant. Keep the real extraction so the wiring is
    // exercised rather than stubbed away.
    actingOrgGrant: actual.actingOrgGrant,
    ACTING_ORG_WILDCARD: actual.ACTING_ORG_WILDCARD,
    // Realm-role gate: real claim reading, so the tests assert on the actual
    // `realm_access` shape rather than a stub's idea of it.
    hasRealmRole: actual.hasRealmRole,
    realmRoles: actual.realmRoles,
  };
});

const provisionUserFromClaims = vi.fn();
const checkSharedAccount = vi.fn();
vi.mock('../../../src/services/auth/provisioning', () => ({
  provisionUserFromClaims: (...args: unknown[]) => provisionUserFromClaims(...args),
  checkSharedAccount: (...args: unknown[]) => checkSharedAccount(...args),
}));

const resolveServiceAccount = vi.fn();
const resolveServiceAccountForClient = vi.fn();
vi.mock('../../../src/services/auth/service_account', () => ({
  resolveServiceAccount: (...args: unknown[]) => resolveServiceAccount(...args),
  resolveServiceAccountForClient: (...args: unknown[]) => resolveServiceAccountForClient(...args),
}));

const { resolveKeycloakSession, resolveHumanSession, resolvePendingChoice, sendAuthFailure } = await import(
  '../resolve_session.js'
);

const setProvider = (provider: 'betterauth' | 'keycloak') => {
  mockAuthConfig.provider = provider;
  mockAuthConfig.keycloak_enabled = provider !== 'betterauth';
  mockAuthConfig.betterauth_enabled = provider !== 'keycloak';
};

const makeRequest = (authorization?: string): FastifyRequest =>
  ({
    headers: authorization ? { authorization } : {},
    // `child` mirrors pino: `resolveServiceSession` binds the service client id
    // onto the request logger. It returns the SAME stub so assertions made
    // against `request.log.warn` still see the calls after the rebind.
    log: (() => {
      const logger: Record<string, unknown> = {
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
      };
      logger.child = vi.fn(() => logger);
      return logger;
    })(),
  }) as unknown as FastifyRequest;

const okClaims = {
  sub: 'user-1',
  email: 'asha@example.org',
  azp: 'signals-ui',
  realm_access: { roles: ['signals_participant'] },
};

/**
 * Reach the human path the way the only caller does.
 *
 * A human token in an `Authorization` header is refused outright now
 * (AUTH-VULN-03/04), so `resolveKeycloakSession` can no longer be used to get
 * here. `resolve_browser_session.ts` verifies the token it pulled out of Redis
 * and hands the claims straight to `resolveHumanSession`; these tests do the
 * same, so what they assert is still the path production runs.
 */
const resolveHuman = async (claims: unknown, request = makeRequest()) => {
  const result = await resolveHumanSession(claims as never, request);
  return { result, request };
};

beforeEach(() => {
  setProvider('betterauth');
  mockKeycloakConfig.session_client_ids = ['signals-ui'];
  mockKeycloakConfig.service_client_ids = ['aggregator-dpg', 'voice-dpg'];
  mockKeycloakConfig.required_realm_roles = ['signals_participant', 'signals_admin'];
  mockKeycloakConfig.forwarded_clients = [];
  looksLikeKeycloakToken.mockReset().mockReturnValue(true);
  verifyKeycloakToken.mockReset().mockResolvedValue({ ok: true, claims: okClaims });
  isServiceAccountToken.mockReset().mockReturnValue(false);
  provisionUserFromClaims.mockReset().mockResolvedValue({
    ok: true,
    created: false,
    user: { id: 'user-1', email: 'asha@example.org', name: 'Asha', role: 'user' },
  });
  const aggregatorService = {
    ok: true,
    user: {
      id: 'usr_service_1',
      email: 'aggregator-dpg-svc@signals.local',
      name: 'aggregator-dpg',
      role: null,
    },
    client_id: 'aggregator-dpg',
  };
  resolveServiceAccount.mockReset().mockResolvedValue(aggregatorService);
  resolveServiceAccountForClient.mockReset().mockResolvedValue(aggregatorService);
});

describe('AUTH_PROVIDER=betterauth — the Keycloak path is inert', () => {
  it('falls through without inspecting the token', async () => {
    const result = await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    expect(result).toEqual({ ok: false, fallthrough: true });
    // Not even a header parse — this is what makes Build 1 a no-op in prod.
    expect(looksLikeKeycloakToken).not.toHaveBeenCalled();
    expect(verifyKeycloakToken).not.toHaveBeenCalled();
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it('falls through with no Authorization header at all', async () => {
    const result = await resolveKeycloakSession(makeRequest());
    expect(result).toEqual({ ok: false, fallthrough: true });
  });
});

describe('AUTH_PROVIDER=keycloak — token validation', () => {
  beforeEach(() => setProvider('keycloak'));

  it('verifies the bearer token it was given', async () => {
    await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    expect(verifyKeycloakToken).toHaveBeenCalledWith('a.b.c');
  });

  it('populates request.user from the mirror on the human path', async () => {
    const { result, request } = await resolveHuman(okClaims);

    expect(result.ok).toBe(true);
    expect(provisionUserFromClaims).toHaveBeenCalledWith(okClaims, request.log, undefined);
    expect(request.user).toEqual({
      id: 'user-1',
      email: 'asha@example.org',
      name: 'Asha',
      role: 'user',
    });
  });

  it('a child identity row gets no org grant, even when the token names one', async () => {
    const childRow = {
      id: '0190aaaa-0000-7000-8000-00000000000b',
      userId: 'user-1',
      role: 'child' as const,
      subjectContactId: 'c-1',
    };
    const request = makeRequest();

    const result = await resolveHumanSession(
      { ...okClaims, signals_acting_orgs: ['org_a'] } as never,
      request,
      childRow,
    );

    expect(result.ok).toBe(true);
    expect(provisionUserFromClaims).toHaveBeenCalledWith(expect.anything(), request.log, childRow);
    expect(request.acting_org_grant).toBeUndefined();
  });

  describe('resolvePendingChoice', () => {
    it('runs the client gate', async () => {
      const request = makeRequest();
      const result = await resolvePendingChoice({ ...okClaims, azp: 'someone-else' } as never, request, 'acc-1');
      expect(result).toMatchObject({ ok: false, failure: { code: 'TOKEN_CLIENT_REJECTED' } });
      expect(checkSharedAccount).not.toHaveBeenCalled();
    });

    it('runs the realm-role gate', async () => {
      const request = makeRequest();
      const result = await resolvePendingChoice({ ...okClaims, realm_access: { roles: [] } } as never, request, 'acc-1');
      expect(result.ok).toBe(false);
      expect(checkSharedAccount).not.toHaveBeenCalled();
    });

    it('refuses a banned shared account and sets no user', async () => {
      checkSharedAccount.mockResolvedValueOnce({ ok: false, code: 'USER_BANNED', message: 'Suspended' });
      const request = makeRequest();

      const result = await resolvePendingChoice(okClaims as never, request, 'acc-1');

      expect(checkSharedAccount).toHaveBeenCalledWith(okClaims, request.log, 'acc-1');
      expect(result).toMatchObject({ ok: false, failure: { status: 403, code: 'USER_BANNED', message: 'Suspended' } });
      expect(request.user).toBeUndefined();
    });

    it('passes with no user and no org grant set', async () => {
      checkSharedAccount.mockResolvedValueOnce({ ok: true });
      const request = makeRequest();

      expect(await resolvePendingChoice(okClaims as never, request, 'acc-1')).toEqual({ ok: true });
      expect(request.user).toBeUndefined();
      expect(request.acting_org_grant).toBeUndefined();
      expect(provisionUserFromClaims).not.toHaveBeenCalled();
    });
  });

  it('surfaces the precise token failure rather than a generic 401', async () => {
    // This began as "does not retry against better-auth" and outlived the
    // fallback: reporting TOKEN_EXPIRED beats a bare 401 for anyone debugging a
    // login, so the specific code is still the contract.
    verifyKeycloakToken.mockResolvedValue({
      ok: false,
      code: 'TOKEN_EXPIRED',
      message: 'expired',
    });

    const result = await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    expect(result.ok).toBe(false);
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(401);
    expect(result.failure.code).toBe('TOKEN_EXPIRED');
  });

  it('logs a rejected token at warn, but an outage at error', async () => {
    const rejected = makeRequest('Bearer a.b.c');
    verifyKeycloakToken.mockResolvedValue({
      ok: false,
      code: 'TOKEN_INVALID',
      message: 'bad signature',
    });
    await resolveKeycloakSession(rejected);
    expect(rejected.log.warn).toHaveBeenCalled();
    expect(rejected.log.error).not.toHaveBeenCalled();

    const outage = makeRequest('Bearer a.b.c');
    verifyKeycloakToken.mockResolvedValue({
      ok: false,
      code: 'KEYCLOAK_UNAVAILABLE',
      message: 'jwks unreachable',
    });
    await resolveKeycloakSession(outage);
    expect(outage.log.error).toHaveBeenCalled();
  });
});

describe('AUTH_PROVIDER=keycloak — no better-auth fallback', () => {
  beforeEach(() => setProvider('keycloak'));

  it('rejects a request with no bearer token instead of falling through', async () => {
    const result = await resolveKeycloakSession(makeRequest());

    expect(result.ok).toBe(false);
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(401);
  });

  it('rejects an opaque better-auth token', async () => {
    looksLikeKeycloakToken.mockReturnValue(false);

    const result = await resolveKeycloakSession(makeRequest('Bearer opaque-token'));

    expect(result.ok).toBe(false);
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(401);
  });
});

describe('service vs human fork (Build 3)', () => {
  beforeEach(() => setProvider('keycloak'));

  const serviceClaims = {
    sub: 'service-account-sub',
    azp: 'aggregator-dpg',
    client_id: 'aggregator-dpg',
  };

  it('resolves a client-credentials token to the service user', async () => {
    isServiceAccountToken.mockReturnValue(true);
    verifyKeycloakToken.mockResolvedValue({ ok: true, claims: serviceClaims });
    const request = makeRequest('Bearer a.b.c');

    const result = await resolveKeycloakSession(request);

    expect(result.ok).toBe(true);
    expect(resolveServiceAccount).toHaveBeenCalledWith(serviceClaims, request.log);
    expect(request.user).toEqual({
      id: 'usr_service_1',
      email: 'aggregator-dpg-svc@signals.local',
      name: 'aggregator-dpg',
      role: null,
    });
  });

  it('never runs a service token through human provisioning', async () => {
    // A service token has no email or phone; provisioning would reject it as
    // NO_IDENTIFIER at best, and must never try to mint a user mirror for it.
    isServiceAccountToken.mockReturnValue(true);
    verifyKeycloakToken.mockResolvedValue({ ok: true, claims: serviceClaims });

    await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  /**
   * AUTH-VULN-03/04. The bearer channel is service-only now: a human session is
   * the `sid` cookie, and honouring a second, script-attachable credential for
   * the same identity would leave the pentest's replay working against an API
   * that had otherwise been fixed. A perfectly valid `signals-ui` token is the
   * case that matters here — it is what the SPA used to hold.
   */
  it('refuses a valid human token presented as a bearer token', async () => {
    const request = makeRequest('Bearer a.b.c');

    const result = await resolveKeycloakSession(request);

    expect(result.ok).toBe(false);
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(401);
    expect(result.failure.code).toBe('BEARER_SESSION_NOT_SUPPORTED');
    // Refused before any of it: no service lookup, and above all no user mirror
    // minted off a credential that reached us the wrong way.
    expect(resolveServiceAccount).not.toHaveBeenCalled();
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
    expect(request.user).toBeUndefined();
  });

  it('refuses a human token from a service-only client', async () => {
    // An integrating DPG's client must not be provisioned as a person. Checked
    // on the human path itself, so it holds for a cookie session too.
    const { result } = await resolveHuman({
      sub: 'x',
      azp: 'aggregator-dpg',
      email: 'someone@example.org',
    });

    expect(result.ok).toBe(false);
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(403);
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it('refuses a human token that carries no azp at all', async () => {
    // The audience gate in verifyKeycloakToken accepts on an `aud` match with no
    // `azp` required, so treating a missing `azp` as "no client to check" let a
    // token with a matching `aud` skip this gate and reach provisioning
    // unattributed. Keycloak always emits `azp`; this must be a rejection.
    const { result } = await resolveHuman({
      sub: 'x',
      email: 'someone@example.org',
      aud: ['signals-ui'],
      realm_access: { roles: ['signals_participant'] },
    });

    expect(result.ok).toBe(false);
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(403);
    expect(result.failure.code).toBe('TOKEN_CLIENT_REJECTED');
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it.each([
    ['SERVICE_CLIENT_UNKNOWN', 401],
    ['SERVICE_CLIENT_NOT_ALLOWED', 403],
    ['SERVICE_ACCOUNT_NOT_PROVISIONED', 403],
    ['SERVICE_ACCOUNT_LOOKUP_FAILED', 500],
  ] as const)('maps service failure %s to HTTP %i', async (code, status) => {
    isServiceAccountToken.mockReturnValue(true);
    verifyKeycloakToken.mockResolvedValue({ ok: true, claims: serviceClaims });
    resolveServiceAccount.mockResolvedValue({ ok: false, code, message: 'nope' });

    const result = await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(status);
    expect(result.failure.code).toBe(code);
  });
});

describe('realm-role gate on the human path (shared-realm defence in depth)', () => {
  beforeEach(() => setProvider('keycloak'));

  /**
   * Resolves a human-path token carrying the given claims.
   *
   * Goes through `resolveHumanSession` rather than `resolveKeycloakSession`,
   * because that is the channel humans actually arrive on now: the cookie
   * session calls it directly with the verified claims, and a HUMAN bearer is
   * refused with `BEARER_SESSION_NOT_SUPPORTED` before the fork is reached
   * (AUTH-VULN-03/04). Driving it through the bearer path would assert the
   * aggregator diagnosis on a route no user can take.
   */
  async function resolveWith(claims: Record<string, unknown>) {
    const { result } = await resolveHuman({
      sub: 'x',
      azp: 'signals-ui',
      email: 'someone@example.org',
      ...claims,
    });
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    return result.failure;
  }

  it('names the aggregator account when an org owner reaches signals', async () => {
    // Shared realm: signing into the aggregator leaves an SSO session Keycloak
    // reuses here silently. Still refused, but "not a participant" reads as
    // "your account is broken" and leaves the user nowhere (#753).
    const failure = await resolveWith({ realm_access: { roles: ['org_owner'] } });
    expect(failure.status).toBe(403);
    expect(failure.code).toBe('TOKEN_AGGREGATOR_ACCOUNT');
    expect(failure.message).toMatch(/aggregator account/i);
    expect(failure.message).toMatch(/different account/i);
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it('names the aggregator account for a coordinator (user_id claim)', async () => {
    const failure = await resolveWith({ user_id: 'agg-1', realm_access: { roles: [] } });
    expect(failure.status).toBe(403);
    expect(failure.code).toBe('TOKEN_AGGREGATOR_ACCOUNT');
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it('keeps the generic message for a token that carries only aggregator_id', async () => {
    // aggregator_id is the former claim name; no deployed realm maps it any more.
    const failure = await resolveWith({ aggregator_id: 'agg-1', realm_access: { roles: [] } });
    expect(failure.status).toBe(403);
    expect(failure.code).toBe('TOKEN_ROLE_REJECTED');
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it('keeps the generic message for a realm user that is neither', async () => {
    // Only claim "you are an aggregator account" when that is certain.
    const failure = await resolveWith({ realm_access: { roles: ['offline_access'] } });
    expect(failure.status).toBe(403);
    expect(failure.code).toBe('TOKEN_ROLE_REJECTED');
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it('refuses a token with no realm_access claim at all', async () => {
    const { result } = await resolveHuman({
      sub: 'x',
      azp: 'signals-ui',
      email: 'someone@example.org',
    });

    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.code).toBe('TOKEN_ROLE_REJECTED');
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it('accepts signals_admin as well as signals_participant', async () => {
    const { result } = await resolveHuman({
      ...okClaims,
      realm_access: { roles: ['signals_admin'] },
    });

    expect(result.ok).toBe(true);
    expect(provisionUserFromClaims).toHaveBeenCalled();
  });

  it('skips the gate when the required-role list is empty (operator opt-out)', async () => {
    mockKeycloakConfig.required_realm_roles = [];

    const { result } = await resolveHuman({
      sub: 'user-1',
      azp: 'signals-ui',
      email: 'asha@example.org',
    });

    expect(result.ok).toBe(true);
  });

  it('does not apply the role gate to service tokens', async () => {
    // Service accounts carry realm-management roles, not signals_participant.
    isServiceAccountToken.mockReturnValue(true);
    verifyKeycloakToken.mockResolvedValue({
      ok: true,
      claims: { sub: 's', azp: 'aggregator-dpg', client_id: 'aggregator-dpg' },
    });

    const result = await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    expect(result.ok).toBe(true);
    expect(resolveServiceAccount).toHaveBeenCalled();
  });
});

describe('failure mapping', () => {
  beforeEach(() => setProvider('keycloak'));

  it.each([
    ['TOKEN_EXPIRED', 401],
    ['TOKEN_INVALID', 401],
    ['TOKEN_CLIENT_REJECTED', 403],
    ['KEYCLOAK_UNAVAILABLE', 503],
    ['KEYCLOAK_NOT_CONFIGURED', 500],
  ] as const)('maps token failure %s to HTTP %i', async (code, status) => {
    verifyKeycloakToken.mockResolvedValue({ ok: false, code, message: 'nope' });

    const result = await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(status);
  });

  it('answers 503 — not 401 — when Keycloak is unreachable', async () => {
    // An outage must not tell every user their session died.
    verifyKeycloakToken.mockResolvedValue({
      ok: false,
      code: 'KEYCLOAK_UNAVAILABLE',
      message: 'jwks unreachable',
    });

    const result = await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(503);
    expect(result.failure.code).toBe('IDENTITY_PROVIDER_UNAVAILABLE');
  });

  it.each([
    ['SELF_SIGNUP_DISABLED', 403],
    ['LOGIN_CHANNEL_DISABLED', 403],
    ['USER_BANNED', 403],
    ['MINOR_ACCOUNT', 403],
    ['NO_IDENTIFIER', 403],
    ['IDENTITY_CONFLICT', 409],
    ['PROVISIONING_FAILED', 500],
  ] as const)('maps provisioning failure %s to HTTP %i', async (code, status) => {
    provisionUserFromClaims.mockResolvedValue({ ok: false, code, message: 'detail' });

    const { result } = await resolveHuman(okClaims);

    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.status).toBe(status);
    expect(result.failure.code).toBe(code);
  });

  it('surfaces the provisioning message to the user, except on a 500', async () => {
    provisionUserFromClaims.mockResolvedValue({
      ok: false,
      code: 'SELF_SIGNUP_DISABLED',
      message: 'Self sign-up is disabled on this instance.',
    });
    let { result } = await resolveHuman(okClaims);
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.message).toBe('Self sign-up is disabled on this instance.');

    // A 500's internal detail must not reach the client.
    provisionUserFromClaims.mockResolvedValue({
      ok: false,
      code: 'PROVISIONING_FAILED',
      message: 'relation "user" does not exist',
    });
    ({ result } = await resolveHuman(okClaims));
    if (result.ok || !('failure' in result)) throw new Error('expected a failure');
    expect(result.failure.message).not.toContain('relation');
  });
});

describe('sendAuthFailure', () => {
  it('replies in the shape the rest of the API uses', () => {
    const reply = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
    };

    sendAuthFailure(reply as never, {
      status: 403,
      code: 'USER_BANNED',
      error: 'Forbidden',
      message: 'Account suspended',
    });

    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith({
      code: 'USER_BANNED',
      error: 'Forbidden',
      message: 'Account suspended',
    });
  });
});

describe('acting-org grant plumbing (§5.1)', () => {
  beforeEach(() => setProvider('keycloak'));

  it('threads the grant off a human token onto the request', async () => {
    const { request } = await resolveHuman({
      ...okClaims,
      signals_acting_orgs: ['org_a', 'org_b'],
    });

    expect(request.acting_org_grant).toEqual(['org_a', 'org_b']);
  });

  it('threads the grant off a service token onto the request', async () => {
    isServiceAccountToken.mockReturnValue(true);
    verifyKeycloakToken.mockResolvedValue({
      ok: true,
      claims: { sub: 's', azp: 'aggregator-dpg', client_id: 'aggregator-dpg', signals_acting_orgs: '*' },
    });
    const request = makeRequest('Bearer a.b.c');

    await resolveKeycloakSession(request);

    expect(request.acting_org_grant).toEqual(['*']);
  });

  it('threads the service client id onto the request and the request logger (#518)', async () => {
    // Since #518 every service org is `network_service`, so `acting_org` can no
    // longer tell the voice bot from aggregator-dpg. `azp` is what carries that
    // distinction into audit — for logging and triage only, never authorization.
    isServiceAccountToken.mockReturnValue(true);
    verifyKeycloakToken.mockResolvedValue({
      ok: true,
      claims: { sub: 's', azp: 'voice-dpg', client_id: 'voice-dpg' },
    });
    resolveServiceAccount.mockResolvedValue({
      ok: true,
      user: {
        id: 'usr_service_2',
        email: 'raya-voice-bot-svc@signals.local',
        name: 'raya-voice-bot',
        role: null,
      },
      client_id: 'voice-dpg',
    });
    const request = makeRequest('Bearer a.b.c');
    const logger = request.log as unknown as { child: ReturnType<typeof vi.fn> };

    const result = await resolveKeycloakSession(request);

    expect(result.ok).toBe(true);
    expect(request.service_client_id).toBe('voice-dpg');
    expect(logger.child).toHaveBeenCalledWith({ service_client_id: 'voice-dpg' });
  });

  it('leaves the service client id undefined on the human path', async () => {
    const { result, request } = await resolveHuman(okClaims);

    expect(result.ok).toBe(true);
    expect(request.service_client_id).toBeUndefined();
  });

  it('leaves the grant undefined when the token carries no claim', async () => {
    // Distinct from an empty grant — acting_org.ts treats undefined as
    // "fall back to the header".
    const { result, request } = await resolveHuman(okClaims);

    // Asserted, because "undefined" is also what a REFUSED resolution leaves
    // behind — without this the test would pass for the wrong reason.
    expect(result.ok).toBe(true);
    expect(request.acting_org_grant).toBeUndefined();
  });
});

describe('forwarded coordinator token (#1054)', () => {
  beforeEach(() => {
    setProvider('keycloak');
    mockKeycloakConfig.forwarded_clients = [
      { user_client_id: 'aggregator-portal', service_client_id: 'aggregator-dpg' },
    ];
  });

  // The coordinator token the spike saw, plus the signals-api audience.
  const coordinatorClaims = {
    sub: 'kc-coordinator-1',
    azp: 'aggregator-portal',
    aud: ['aggregator-api', 'signals-ui', 'account', 'signals-api'],
    user_id: 'usr_coordinator_1',
    signals_acting_orgs: 'org_bbmp',
    realm_access: { roles: ['aggregator_coordinator'] },
  };

  it('runs as the paired service account, records the coordinator, and keeps the grant', async () => {
    verifyKeycloakToken.mockResolvedValue({ ok: true, claims: coordinatorClaims });
    const request = makeRequest('Bearer a.b.c');
    const logger = request.log as unknown as { child: ReturnType<typeof vi.fn> };

    const result = await resolveKeycloakSession(request);

    expect(result.ok).toBe(true);
    expect(resolveServiceAccountForClient).toHaveBeenCalledWith('aggregator-dpg', request.log);
    expect(resolveServiceAccount).not.toHaveBeenCalled();
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
    expect(request.user.id).toBe('usr_service_1');
    expect(request.service_client_id).toBe('aggregator-dpg');
    expect(request.acting_org_grant).toEqual(['org_bbmp']);
    expect(request.forwarded_user).toEqual({
      sub: 'kc-coordinator-1',
      user_id: 'usr_coordinator_1',
      azp: 'aggregator-portal',
      roles: [],
    });
    expect(logger.child).toHaveBeenCalledWith({
      service_client_id: 'aggregator-dpg',
      forwarded_sub: 'kc-coordinator-1',
      forwarded_azp: 'aggregator-portal',
    });
  });

  it('reads a one-element array grant the same way', async () => {
    verifyKeycloakToken.mockResolvedValue({
      ok: true,
      claims: { ...coordinatorClaims, signals_acting_orgs: ['org_bbmp'] },
    });
    const request = makeRequest('Bearer a.b.c');

    await resolveKeycloakSession(request);

    expect(request.acting_org_grant).toEqual(['org_bbmp']);
  });

  it('records an absent user_id claim as undefined', async () => {
    const { user_id: _omit, ...claims } = coordinatorClaims;
    verifyKeycloakToken.mockResolvedValue({ ok: true, claims });
    const request = makeRequest('Bearer a.b.c');

    await resolveKeycloakSession(request);

    expect(request.forwarded_user?.user_id).toBeUndefined();
  });

  describe('roles claim (#1052)', () => {
    async function rolesFor(roles: unknown) {
      verifyKeycloakToken.mockResolvedValue({
        ok: true,
        claims: roles === undefined ? coordinatorClaims : { ...coordinatorClaims, roles },
      });
      const request = makeRequest('Bearer a.b.c');
      await resolveKeycloakSession(request);
      return request.forwarded_user?.roles;
    }

    it('keeps plain roles once and drops acting: entries and empty strings', async () => {
      expect(await rolesFor(['coordinator', 'acting:abc:org_admin', 'coordinator', ''])).toEqual([
        'coordinator',
      ]);
    });

    it('reads a single string claim as one role', async () => {
      expect(await rolesFor('org_admin')).toEqual(['org_admin']);
    });

    it('reads no claim as no roles', async () => {
      expect(await rolesFor(undefined)).toEqual([]);
    });

    it('reads a non-string claim as no roles', async () => {
      expect(await rolesFor(42)).toEqual([]);
    });
  });

  describe('an owner working as their own coordinator account (#1307)', () => {
    const OWN = '7b0c2f5e-1d34-4a6b-9c8d-0e1f2a3b4c5d';
    const OTHER = '9d8e7f6a-5b4c-4d3e-8f2a-1b0c9d8e7f6a';
    const { user_id: _omit, ...loginClaims } = coordinatorClaims;
    const ownerClaims = {
      ...loginClaims,
      roles: ['org_admin', `acting:${OWN}:coordinator`, `acting:${OWN}:pii_access`],
    };

    async function resolveNaming(header: string | string[] | undefined, claims: object = ownerClaims) {
      verifyKeycloakToken.mockResolvedValue({ ok: true, claims });
      const request = makeRequest('Bearer a.b.c');
      if (header !== undefined) request.headers['x-acting-coordinator-id'] = header;
      return { result: await resolveKeycloakSession(request), request };
    }

    it.each([OWN, ` ${OWN.toUpperCase()} `])('uses only the roles of the account named (%j)', async (header) => {
      const { result, request } = await resolveNaming(header);

      expect(result.ok).toBe(true);
      expect(request.forwarded_user).toMatchObject({ user_id: OWN, roles: ['coordinator', 'pii_access'] });
    });

    it('uses the owner roles when no account is named', async () => {
      const { request } = await resolveNaming(undefined);

      expect(request.forwarded_user?.user_id).toBeUndefined();
      expect(request.forwarded_user?.roles).toEqual(['org_admin']);
    });

    it.each([
      ['an account the token does not list', OTHER],
      ['an empty value', ''],
      ['a value that is not an account id', 'coordinator'],
      ['a repeated header', [OWN, OWN]],
    ])('refuses %s before any user is set', async (_label, header) => {
      const { result, request } = await resolveNaming(header);

      expect(result).toMatchObject({
        ok: false,
        failure: { status: 403, code: 'ACTING_COORDINATOR_NOT_GRANTED' },
      });
      expect(request.user).toBeUndefined();
      expect(request.forwarded_user).toBeUndefined();
      expect(resolveServiceAccountForClient).not.toHaveBeenCalled();
    });

    it("keeps a coordinator token's own account and roles, whatever the header names", async () => {
      const { request } = await resolveNaming(OTHER, {
        ...coordinatorClaims,
        roles: ['coordinator', `acting:${OTHER}:org_admin`],
      });

      expect(request.forwarded_user).toMatchObject({ user_id: 'usr_coordinator_1', roles: ['coordinator'] });
    });
  });

  it('maps a missing paired service account to the service failure', async () => {
    verifyKeycloakToken.mockResolvedValue({ ok: true, claims: coordinatorClaims });
    resolveServiceAccountForClient.mockResolvedValue({
      ok: false,
      code: 'SERVICE_ACCOUNT_NOT_PROVISIONED',
      message: 'no service account',
    });
    const request = makeRequest('Bearer a.b.c');

    const result = await resolveKeycloakSession(request);

    expect(result).toMatchObject({ ok: false, failure: { code: 'SERVICE_ACCOUNT_NOT_PROVISIONED' } });
    expect(request.forwarded_user).toBeUndefined();
  });

  it.each([
    ['no grant', undefined],
    ['an empty grant', []],
    ['a wildcard grant', ['*']],
    ['a two-org grant', ['org_bbmp', 'org_other']],
  ])('fails closed on %s before any user is set', async (_label, grant) => {
    verifyKeycloakToken.mockResolvedValue({
      ok: true,
      claims: { ...coordinatorClaims, signals_acting_orgs: grant },
    });
    const request = makeRequest('Bearer a.b.c');

    const result = await resolveKeycloakSession(request);

    expect(result).toMatchObject({
      ok: false,
      failure: { status: 403, code: 'ACTING_ORG_CLAIM_MISSING' },
    });
    expect(request.user).toBeUndefined();
    expect(request.forwarded_user).toBeUndefined();
    expect(resolveServiceAccountForClient).not.toHaveBeenCalled();
  });

  it('refuses a forwarded-client token on the cookie (human) path', async () => {
    const { result } = await resolveHuman({ ...okClaims, azp: 'aggregator-portal' });

    expect(result).toMatchObject({ ok: false, failure: { code: 'TOKEN_CLIENT_REJECTED' } });
    expect(provisionUserFromClaims).not.toHaveBeenCalled();
  });

  it('maps FORWARDED_TOKEN_REJECTED to a 401', async () => {
    verifyKeycloakToken.mockResolvedValue({
      ok: false,
      code: 'FORWARDED_TOKEN_REJECTED',
      message: 'not addressed to signals-api',
    });

    const result = await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    expect(result).toMatchObject({
      ok: false,
      failure: { status: 401, code: 'FORWARDED_TOKEN_REJECTED' },
    });
  });

  it('still refuses a portal token when no forwarded clients are configured', async () => {
    mockKeycloakConfig.forwarded_clients = [];
    verifyKeycloakToken.mockResolvedValue({ ok: true, claims: coordinatorClaims });

    const result = await resolveKeycloakSession(makeRequest('Bearer a.b.c'));

    expect(result).toMatchObject({ ok: false, failure: { code: 'BEARER_SESSION_NOT_SUPPORTED' } });
  });
});
