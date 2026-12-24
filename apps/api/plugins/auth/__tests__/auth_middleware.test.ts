import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// --- mocks (hoisted) -------------------------------------------------------
// `auth_middleware` has three dependencies here: the native api-key verifier,
// `authConfig` (the kill switch) and the account store (api-key owner lookup).
// A queued owner row is split by the fake store into the account (id, role)
// and its contact (name, email), the way the real store holds them.
const {
  verifyApiKey,
  authConfigState,
  dbState,
  rowQueue,
  lookedUp,
} = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  verifyApiKey: vi.fn((_key: any): Promise<any> => Promise.resolve({ valid: false })),
  authConfigState: {
    middleware_enabled: true,
    keycloak_enabled: true,
    service_narrowed_client_ids: ['qr-form'],
    voice_fence_mode: 'off',
    voice_client_ids: [] as string[],
  },
  // Set `failWith` to make the next query reject, without monkey-patching the
  // row queue (an override there leaks into every later test in the file).
  dbState: { failWith: null as Error | null },
  rowQueue: [] as OwnerRow[][],
  lookedUp: [] as string[],
}));

interface OwnerRow {
  id: string;
  email: string | null;
  name: string | null;
  role: string | null;
}

const contacts = new Map<string, OwnerRow>();

vi.mock('@api/src/services/accounts/account_store', () => ({
  findAccountById: async (id: string) => {
    lookedUp.push(id);
    if (dbState.failWith) throw dbState.failWith;
    const [row] = rowQueue.shift() ?? [];
    if (!row) return null;
    contacts.set(row.id, row);
    return { id: row.id, role: row.role, accountType: 'participant' };
  },
  readContact: async (id: string) => {
    const row = contacts.get(id);
    if (!row) return null;
    return { name: row.name, email: row.email, phone: null, emailVerified: false, phoneVerified: false };
  },
}));

vi.mock('../verify_api_key', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  verifyApiKey: (k: any) => verifyApiKey(k),
}));

// authConfig drives the middleware; keycloakConfig/databasesConfig are only
// imported by the Keycloak path, which is stubbed below, so empty shapes suffice.
vi.mock('@api/src/config', () => ({
  authConfig: authConfigState,
  keycloakConfig: {},
  databasesConfig: {},
}));

// The Keycloak branch has its own coverage in `resolve_session.test.ts`, so stub
// it to never resolve — this keeps the whole Keycloak graph (provisioning,
// service_account, redis) out of this suite. Since #517 removed better-auth there
// is nothing after it, so an unresolved request now 401s here.
vi.mock('../resolve_session', () => ({
  resolveKeycloakSession: vi.fn(async () => ({ ok: false, fallthrough: true })),
  sendAuthFailure: (reply: { status(c: number): unknown }, failure: { status: number }) =>
    reply.status(failure.status),
}));

/**
 * Stubbed for the same reason as `resolve_session` above, and it was missing:
 * without it this suite imported the real cookie channel, which reaches the
 * session store and constructs an ioredis client against 127.0.0.1:6379 — the
 * exact thing the comment above says the suite keeps out.
 *
 * What is asserted through it here is ORDERING, which only this file can see:
 * that the cookie channel runs after the api key and before the bearer path,
 * and that each of its three outcomes routes correctly. The contents of those
 * outcomes — the CSRF comparison, the refresh classification — belong to
 * `resolve_browser_session.test.ts` and are asserted there against the real
 * implementation.
 */
const resolveBrowserSession = vi.fn(async () => ({ ok: false, fallthrough: true }) as unknown);
vi.mock('../resolve_browser_session', () => ({
  resolveBrowserSession: (...a: unknown[]) => resolveBrowserSession(...(a as [])),
  SESSION_COOKIE: 'sid',
  CSRF_HEADER: 'x-csrf-token',
  clearSessionCookie: vi.fn(),
}));

// The OPA call itself; the decision handling in `opa_decision.ts` runs for
// real. Allows by default so the earlier forwarded cases reach the route as before.
vi.mock('@api/src/services/authz/opa_client', () => ({
  queryOpa: vi.fn(async () => ({
    kind: 'ok',
    body: { result: { allow: true, reasons: [], mode: 'enforce' } },
  })),
}));

import { resolveKeycloakSession } from '../resolve_session';
import { queryOpa } from '@api/src/services/authz/opa_client';
import {
  auth_middleware,
  auth_middleware_if_enabled,
} from '../auth_middleware';

// --- fakes -----------------------------------------------------------------

interface FakeReply {
  statusCode: number;
  body: unknown;
  sendCount: number;
  contentType?: string;
  status(c: number): FakeReply;
  code(c: number): FakeReply;
  type(t: string): FakeReply;
  send(b: unknown): FakeReply;
}

function makeReply(): FakeReply {
  return {
    statusCode: 0,
    body: undefined,
    sendCount: 0,
    status(c) {
      this.statusCode = c;
      return this;
    },
    code(c) {
      this.statusCode = c;
      return this;
    },
    type(t) {
      this.contentType = t;
      return this;
    },
    send(b) {
      this.body = b;
      this.sendCount += 1;
      return this;
    },
  };
}

type FakeRequest = {
  headers: Record<string, string | string[] | undefined>;
  permissions?: Record<string, string[]>;
  user?: unknown;
};

function makeRequest(over: Partial<FakeRequest> = {}): FakeRequest {
  return { headers: {}, ...over };
}

async function run(
  middleware: typeof auth_middleware,
  request: FakeRequest,
): Promise<FakeReply> {
  const reply = makeReply();
  await middleware(
    request as unknown as Parameters<typeof auth_middleware>[0],
    reply as unknown as Parameters<typeof auth_middleware>[1],
  );
  return reply;
}

function bodyOf(reply: FakeReply) {
  return reply.body as { code: string; error: string; message: string };
}

beforeEach(() => {
  vi.clearAllMocks();
  rowQueue.length = 0;
  lookedUp.length = 0;
  contacts.clear();
  dbState.failWith = null;
  authConfigState.middleware_enabled = true;
  verifyApiKey.mockResolvedValue({ valid: false });
  resolveBrowserSession.mockResolvedValue({ ok: false, fallthrough: true });
});

// ---------------------------------------------------------------------------
// Cookie path (after the api key, before the bearer)
// ---------------------------------------------------------------------------

describe('browser session cookie', () => {
  const CSRF_FAILURE = {
    status: 403,
    code: 'CSRF_TOKEN_INVALID',
    error: 'Forbidden',
    message: 'Missing or invalid CSRF token',
  };

  it('stops on a resolved cookie session without consulting the bearer path', async () => {
    resolveBrowserSession.mockResolvedValue({ ok: true });

    const reply = await run(auth_middleware, makeRequest());

    expect(reply.statusCode).toBe(0);
    expect(resolveKeycloakSession).not.toHaveBeenCalled();
  });

  it('fails the request on a CSRF failure rather than falling through', async () => {
    // Falling through here would let an unsafe cross-site request keep looking
    // for another channel to accept it.
    resolveBrowserSession.mockResolvedValue({ ok: false, failure: CSRF_FAILURE });

    const reply = await run(auth_middleware, makeRequest());

    expect(reply.statusCode).toBe(403);
    expect(resolveKeycloakSession).not.toHaveBeenCalled();
  });

  it('falls through to the bearer path when no cookie was sent', async () => {
    const reply = await run(auth_middleware, makeRequest());

    // Reaching the later channels IS the fallthrough. With no bearer and no
    // better-auth session either, the request ends unauthenticated — which is
    // the point: the cookie channel declined rather than answering.
    expect(resolveKeycloakSession).toHaveBeenCalled();
    expect(reply.statusCode).toBe(401);
  });

  it('is not consulted at all when an api key is present', async () => {
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'u1' });
    rowQueue.push([{ id: 'u1', email: 'a@b.com', name: 'Ada', role: 'user' }]);

    await run(auth_middleware, makeRequest({ headers: { 'x-api-key': 'k' } }));

    expect(resolveBrowserSession).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// API key path (highest priority)
// ---------------------------------------------------------------------------

describe('auth_middleware — api-key path', () => {
  it('hydrates request.user from the key owner row and does not reply', async () => {
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'u1' });
    rowQueue.push([
      { id: 'u1', email: 'a@b.com', name: 'Ada', role: 'user' },
    ]);
    const request = makeRequest({ headers: { 'x-api-key': 'k-live' } });

    const reply = await run(auth_middleware, request);

    expect(reply.sendCount).toBe(0);
    expect(reply.statusCode).toBe(0);
    expect(request.user).toEqual({
      id: 'u1',
      email: 'a@b.com',
      name: 'Ada',
      role: 'user',
    });
    // Owner lookup is keyed on the resolved account id.
    expect(lookedUp).toEqual(['u1']);
    // The verified key's owner, for routes that judge the service principal.
    expect(request.api_key_user_id).toBe('u1');
  });

  it('wins over a cookie presented alongside it — neither later channel is consulted', async () => {
    // Precedence when BOTH credentials are present, which the no-cookie case
    // above cannot show. A service caller that also happens to carry a cookie
    // must still be identified by its key, or a stale browser session could
    // silently re-attribute a partner's writes to a human.
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'u1' });
    rowQueue.push([{ id: 'u1', email: 'a@b.com', name: 'Ada', role: 'user' }]);
    const request = makeRequest({
      headers: { 'x-api-key': 'k-live', cookie: 'session=xyz' },
    });

    const reply = await run(auth_middleware, request);

    expect(reply.sendCount).toBe(0);
    expect(request.user).toMatchObject({ id: 'u1', email: 'a@b.com' });
    expect(resolveBrowserSession).not.toHaveBeenCalled();
    expect(resolveKeycloakSession).not.toHaveBeenCalled();
  });



  it('normalises a null owner email to an empty string', async () => {
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'u1' });
    rowQueue.push([{ id: 'u1', email: null, name: 'Ada', role: 'user' }]);
    const request = makeRequest({ headers: { 'x-api-key': 'k-live' } });

    await run(auth_middleware, request);

    expect(request.user).toEqual({
      id: 'u1',
      email: '',
      name: 'Ada',
      role: 'user',
    });
  });

  it('reports a service owner with no stored name and no contact as empty strings', async () => {
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'svc-1' });
    rowQueue.push([{ id: 'svc-1', email: null, name: null, role: null }]);
    const request = makeRequest({ headers: { 'x-api-key': 'k-live' } });

    await run(auth_middleware, request);

    expect(request.user).toEqual({ id: 'svc-1', email: '', name: '', role: null });
  });

  it('still authenticates with only the id when the owner row is missing', async () => {
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'ghost' });
    rowQueue.push([]); // owner row deleted / not found
    const request = makeRequest({ headers: { 'x-api-key': 'k-live' } });

    const reply = await run(auth_middleware, request);

    expect(reply.sendCount).toBe(0);
    expect(request.user).toEqual({ id: 'ghost' });
  });

  it('a key with no account gets the unknown-key 403 and no caller lookup runs', async () => {
    // verifyApiKey answers { valid: false } for a NULL user_id (verify_api_key.test.ts).
    verifyApiKey.mockResolvedValue({ valid: false });
    const request = makeRequest({ headers: { 'x-api-key': 'k-org-only' } });

    const reply = await run(auth_middleware, request);

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).code).toBe('INVALID_API_KEY');
    expect(request.user).toBeUndefined();
    expect(request.api_key_user_id).toBeUndefined();
    expect(lookedUp).toHaveLength(0);
    expect(resolveBrowserSession).not.toHaveBeenCalled();
    expect(resolveKeycloakSession).not.toHaveBeenCalled();
  });


  it('403 INVALID_API_KEY when the key is invalid', async () => {
    verifyApiKey.mockResolvedValue({ valid: false });
    const request = makeRequest({ headers: { 'x-api-key': 'bogus' } });

    const reply = await run(auth_middleware, request);

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).code).toBe('INVALID_API_KEY');
    // NOTE: the machine-readable code lives in `code`; `error` carries the
    // human/HTTP label, unlike the `{ error: '<CODE>' }` shape used by routes.
    expect(bodyOf(reply).error).toBe('Forbidden');
    expect(bodyOf(reply).message).toBe('Invalid API key provided');
    expect(request.user).toBeUndefined();
  });


  it('403s a bad key WITHOUT falling back to a valid session', async () => {
    verifyApiKey.mockResolvedValue({ valid: false });
    const request = makeRequest({
      headers: { 'x-api-key': 'bogus', cookie: 'session=valid' },
    });

    const reply = await run(auth_middleware, request);

    expect(reply.statusCode).toBe(403);
    expect(request.user).toBeUndefined();
  });

  it('treats a duplicated (array) x-api-key header as absent, not as a key attempt', async () => {
    const request = makeRequest({
      headers: { 'x-api-key': ['k1', 'k2'] },
    });

    const reply = await run(auth_middleware, request);

    // The point is that it is not treated as a *key* — it falls past the api-key
    // branch entirely rather than 403ing. With no other credential it now 401s,
    // where before #517 better-auth's session read was the next thing to try.
    expect(verifyApiKey).not.toHaveBeenCalled();
    expect(reply.statusCode).toBe(401);
  });

  it('treats an empty-string x-api-key as a key attempt and 403s', async () => {
    verifyApiKey.mockResolvedValue({ valid: false });

    const reply = await run(
      auth_middleware,
      makeRequest({ headers: { 'x-api-key': '' } }),
    );

    expect(verifyApiKey).toHaveBeenCalledWith('');
    expect(reply.statusCode).toBe(403);
  });

  it('propagates an owner-lookup failure instead of replying (no try/catch)', async () => {
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'u1' });
    dbState.failWith = new Error('db down');

    await expect(
      run(auth_middleware, makeRequest({ headers: { 'x-api-key': 'k' } })),
    ).rejects.toThrow('db down');
  });

  it('propagates a verifyApiKey rejection instead of replying', async () => {
    verifyApiKey.mockRejectedValue(new Error('auth service down'));

    await expect(
      run(auth_middleware, makeRequest({ headers: { 'x-api-key': 'k' } })),
    ).rejects.toThrow('auth service down');
  });
});

// ---------------------------------------------------------------------------
// Nothing resolved. Before #517 better-auth's session read was the last
// fallback here; with it gone, an unresolved request is simply unauthenticated.
// ---------------------------------------------------------------------------

describe('auth_middleware — no credential resolves', () => {


  it('401 UNAUTHORIZED when no channel resolves the request', async () => {
      const request = makeRequest({ headers: {} });

    const reply = await run(auth_middleware, request);

    expect(reply.statusCode).toBe(401);
    expect(bodyOf(reply).code).toBe('UNAUTHORIZED');
    expect(bodyOf(reply).error).toBe('Unauthorized');
    expect(bodyOf(reply).message).toBe('Missing or invalid authentication');
    expect(request.user).toBeUndefined();
  });


  it('never consults the api-key path when no key header is present', async () => {
    await run(auth_middleware, makeRequest());

    expect(verifyApiKey).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Idempotency — routes under a group hook run this twice by design.
// ---------------------------------------------------------------------------

describe('auth_middleware — idempotency (called twice per request by design)', () => {
  it('is idempotent on the api-key path', async () => {
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'u1' });
    const row = { id: 'u1', email: 'a@b.com', name: 'Ada', role: 'admin' };
    rowQueue.push([row], [row]);
    const request = makeRequest({ headers: { 'x-api-key': 'k-live' } });

    const first = await run(auth_middleware, request);
    const afterFirst = request.user;
    const second = await run(auth_middleware, request);

    expect(first.sendCount).toBe(0);
    expect(second.sendCount).toBe(0);
    expect(request.user).toEqual(afterFirst);
    expect(request.user).toEqual({
      id: 'u1',
      email: 'a@b.com',
      name: 'Ada',
      role: 'admin',
    });
    expect(verifyApiKey).toHaveBeenCalledTimes(2);
  });


  it('an already-authenticated request is still re-verified (no short-circuit)', async () => {
    verifyApiKey.mockResolvedValue({ valid: false });
    const request = makeRequest({
      headers: { 'x-api-key': 'revoked' },
      user: { id: 'u1' },
    });

    const reply = await run(auth_middleware, request);

    expect(reply.statusCode).toBe(403);
    expect(verifyApiKey).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Kill switch
// ---------------------------------------------------------------------------

describe('auth_middleware_if_enabled', () => {
  it('short-circuits with no auth work when the middleware is disabled', async () => {
    authConfigState.middleware_enabled = false;
    const request = makeRequest({ headers: { 'x-api-key': 'bogus' } });

    const reply = await run(auth_middleware_if_enabled, request);

    expect(reply.sendCount).toBe(0);
    expect(reply.statusCode).toBe(0);
    expect(verifyApiKey).not.toHaveBeenCalled();
    expect(request.user).toBeUndefined();
  });

  it('does not 401 an anonymous request when disabled', async () => {
    authConfigState.middleware_enabled = false;

    const reply = await run(auth_middleware_if_enabled, makeRequest());

    expect(reply.sendCount).toBe(0);
  });

  it('delegates to auth_middleware when enabled (api-key path)', async () => {
    verifyApiKey.mockResolvedValue({ valid: true, userId: 'u1' });
    rowQueue.push([{ id: 'u1', email: 'a@b.com', name: 'Ada', role: 'user' }]);
    const request = makeRequest({ headers: { 'x-api-key': 'k-live' } });

    const reply = await run(auth_middleware_if_enabled, request);

    expect(reply.sendCount).toBe(0);
    expect(request.user).toEqual({
      id: 'u1',
      email: 'a@b.com',
      name: 'Ada',
      role: 'user',
    });
  });

  it('propagates the 403 from an invalid key when enabled', async () => {
    verifyApiKey.mockResolvedValue({ valid: false });

    const reply = await run(
      auth_middleware_if_enabled,
      makeRequest({ headers: { 'x-api-key': 'bogus' } }),
    );

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).code).toBe('INVALID_API_KEY');
  });

  it('propagates the 401 from an unauthenticated request when enabled', async () => {
  
    const reply = await run(auth_middleware_if_enabled, makeRequest());

    expect(reply.statusCode).toBe(401);
    expect(bodyOf(reply).code).toBe('UNAUTHORIZED');
  });
});

// ---------------------------------------------------------------------------
// Forwarded coordinator token (#1054): capability routes only
// ---------------------------------------------------------------------------

describe('forwarded coordinator token — route allowlist', () => {
  const FORWARDED = { sub: 'kc-1', user_id: 'usr_c1', azp: 'aggregator-portal', roles: ['coordinator'] };

  function forwardedOn(rbac: unknown) {
    vi.mocked(resolveKeycloakSession).mockImplementationOnce(async (req) => {
      Object.assign(req, { user: { id: 'usr_service_1' }, forwarded_user: FORWARDED });
      return { ok: true };
    });
    return { headers: {}, routeOptions: { config: { rbac } } } as unknown as FakeRequest;
  }

  it.each([
    ['a signed_in rule', { access: 'signed_in' }],
    ['a service rule', { access: 'service' }],
    ['a public rule', { access: 'public' }],
    ['no declaration', undefined],
    ['a malformed declaration', { capability: 'not.a.capability' }],
  ])('refuses a forwarded caller on a route with %s', async (_label, rbac) => {
    const reply = await run(auth_middleware, forwardedOn(rbac));
    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).code).toBe('FORWARDED_ROUTE_NOT_ALLOWED');
  });

  it('lets a forwarded caller through to acting_org on a capability route', async () => {
    const request = forwardedOn({ capability: 'profiles.onboard' });
    const reply = await run(auth_middleware, request);
    expect(reply.sendCount).toBe(0);
    expect(reply.statusCode).toBe(0);
  });

  it('leaves an ordinary service bearer alone on a service route', async () => {
    vi.mocked(resolveKeycloakSession).mockImplementationOnce(async (req) => {
      Object.assign(req, { user: { id: 'usr_service_1' } });
      return { ok: true };
    });
    const request = { headers: {}, routeOptions: { config: { rbac: { access: 'service' } } } };
    const reply = await run(auth_middleware, request as unknown as FakeRequest);
    expect(reply.sendCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Forwarded coordinator token: permission check through OPA (#1052)
// ---------------------------------------------------------------------------

describe('forwarded coordinator token — OPA permission check', () => {
  const FORWARDED = {
    sub: 'kc-1',
    user_id: 'usr_c1',
    azp: 'aggregator-portal',
    roles: ['coordinator'],
  };

  function forwardedOn(capability: string) {
    vi.mocked(resolveKeycloakSession).mockImplementationOnce(async (req) => {
      Object.assign(req, {
        user: { id: 'usr_service_1', email: 'svc@example.org', name: 'Service' },
        forwarded_user: FORWARDED,
      });
      return { ok: true };
    });
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const request = {
      headers: {},
      log,
      routeOptions: { config: { rbac: { capability } } },
    } as unknown as FakeRequest;
    return { request, log };
  }

  it('sends the roles and the route capability', async () => {
    const { request } = forwardedOn('profiles.view');
    await run(auth_middleware, request);
    expect(queryOpa).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { input: { roles: ['coordinator'], capability: 'profiles.view' } },
      }),
      expect.anything(),
    );
  });

  it('refuses with 503 when the decision is unavailable', async () => {
    vi.mocked(queryOpa).mockResolvedValueOnce({ kind: 'unavailable', reason: 'timeout' });
    const { request } = forwardedOn('profiles.view');
    const reply = await run(auth_middleware, request);
    expect(reply.statusCode).toBe(503);
    expect(bodyOf(reply).code).toBe('PERMISSIONS_UNAVAILABLE');
  });

  it('refuses with 403 naming the capability on an enforced deny', async () => {
    vi.mocked(queryOpa).mockResolvedValueOnce({
      kind: 'ok',
      body: {
        result: { allow: false, reasons: ['role coordinator lacks profiles.export'], mode: 'enforce' },
      },
    });
    const { request } = forwardedOn('profiles.export');
    const reply = await run(auth_middleware, request);
    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).code).toBe('CAPABILITY_NOT_HELD');
    expect(String(bodyOf(reply).message)).toContain('profiles.export');
    expect(JSON.stringify(bodyOf(reply))).not.toContain('lacks');
  });

  it('logs and continues on a deny in log mode, with no personal data', async () => {
    vi.mocked(queryOpa).mockResolvedValueOnce({
      kind: 'ok',
      body: { result: { allow: false, reasons: ['no role grants profiles.export'], mode: 'log' } },
    });
    const { request, log } = forwardedOn('profiles.export');
    const reply = await run(auth_middleware, request);
    expect(reply.sendCount).toBe(0);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [fields, message] = log.warn.mock.calls[0] ?? [];
    expect(message).toBe('capability_check_would_refuse');
    expect(fields).toEqual({
      capability: 'profiles.export',
      roles_count: 1,
      reasons: ['no role grants profiles.export'],
      forwarded_sub: 'kc-1',
    });
    expect(JSON.stringify(fields)).not.toMatch(/svc@example\.org|Service|phone|email|name/);
  });

  it('continues on an allow', async () => {
    const { request, log } = forwardedOn('profiles.view');
    const reply = await run(auth_middleware, request);
    expect(reply.sendCount).toBe(0);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('never checks a non-forwarded service bearer', async () => {
    vi.mocked(resolveKeycloakSession).mockImplementationOnce(async (req) => {
      Object.assign(req, { user: { id: 'usr_service_1' } });
      return { ok: true };
    });
    const request = { headers: {}, routeOptions: { config: { rbac: { capability: 'profiles.view' } } } };
    const reply = await run(auth_middleware, request as unknown as FakeRequest);
    expect(reply.sendCount).toBe(0);
    expect(queryOpa).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Caller x route rule (#1060): owner routes, narrowed service tokens
// ---------------------------------------------------------------------------

describe('caller and route rule matrix', () => {
  const FORWARDED = { sub: 'kc-1', user_id: 'usr_c1', azp: 'aggregator-portal', roles: ['coordinator'] };
  const RULES = {
    capability: { capability: 'profiles.view' },
    owner: { owner: true, capability: 'profiles.view' },
    ownerNarrowed: { owner: true, capability: 'profiles.view', narrowed_service: true },
    capabilityNarrowed: { capability: 'profiles.onboard', narrowed_service: true },
    access: { access: 'signed_in' },
  } as const;
  type RuleName = keyof typeof RULES;

  function requestOn(rule: RuleName, headers: Record<string, string> = {}) {
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    return {
      headers,
      log,
      routeOptions: { config: { rbac: RULES[rule] } },
    } as unknown as FakeRequest;
  }

  function bearer(fields: Record<string, unknown>) {
    vi.mocked(resolveKeycloakSession).mockImplementationOnce(async (req) => {
      Object.assign(req, { user: { id: 'usr_service_1' }, ...fields });
      return { ok: true };
    });
  }

  const forwarded = () => bearer({ service_client_id: 'aggregator-dpg', forwarded_user: FORWARDED });
  const narrowed = () => bearer({ service_client_id: 'qr-form' });
  const service = () => bearer({ service_client_id: 'aggregator-dpg' });
  const cookie = () => {
    resolveBrowserSession.mockImplementationOnce(async (...args: unknown[]) => {
      Object.assign(args[0] as object, { user: { id: 'usr_owner' } });
      return { ok: true };
    });
  };

  describe('forwarded coordinator (F)', () => {
    it.each<RuleName>(['capability', 'owner', 'ownerNarrowed', 'capabilityNarrowed'])(
      'asks OPA on a %s route',
      async (rule) => {
        forwarded();
        const reply = await run(auth_middleware, requestOn(rule));
        expect(reply.sendCount).toBe(0);
        expect(queryOpa).toHaveBeenCalledTimes(1);
      },
    );

    it('refuses with 403 on an owner route the coordinator lacks the capability for', async () => {
      vi.mocked(queryOpa).mockResolvedValueOnce({
        kind: 'ok',
        body: { result: { allow: false, reasons: [], mode: 'enforce' } },
      });
      forwarded();
      const reply = await run(auth_middleware, requestOn('owner'));
      expect(reply.statusCode).toBe(403);
      expect(bodyOf(reply).code).toBe('CAPABILITY_NOT_HELD');
    });

    it('refuses an access route', async () => {
      forwarded();
      const reply = await run(auth_middleware, requestOn('access'));
      expect(reply.statusCode).toBe(403);
      expect(bodyOf(reply).code).toBe('FORWARDED_ROUTE_NOT_ALLOWED');
    });
  });

  describe('rollout and default settings', () => {
    afterEach(() => {
      authConfigState.service_narrowed_client_ids = ['qr-form'];
    });

    it("checks a forwarded token through OPA when its service client is also narrowed", async () => {
      authConfigState.service_narrowed_client_ids = ['aggregator-dpg'];
      forwarded();
      const reply = await run(auth_middleware, requestOn('owner'));
      expect(reply.sendCount).toBe(0);
      expect(queryOpa).toHaveBeenCalledTimes(1);
    });

    it('refuses that forwarded token on an access route', async () => {
      authConfigState.service_narrowed_client_ids = ['aggregator-dpg'];
      forwarded();
      const reply = await run(auth_middleware, requestOn('access'));
      expect(bodyOf(reply).code).toBe('FORWARDED_ROUTE_NOT_ALLOWED');
    });

    it('treats every service token as an ordinary service caller when the list is empty', async () => {
      authConfigState.service_narrowed_client_ids = [];
      narrowed();
      const reply = await run(auth_middleware, requestOn('capability'));
      expect(reply.sendCount).toBe(0);
      expect(queryOpa).not.toHaveBeenCalled();
    });
  });

  it('replies 503 to a forwarded token on an owner route when OPA cannot answer', async () => {
    vi.mocked(queryOpa).mockResolvedValueOnce({ kind: 'unavailable', reason: 'timeout' });
    forwarded();
    const reply = await run(auth_middleware, requestOn('owner'));
    expect(reply.statusCode).toBe(503);
    expect(bodyOf(reply).code).toBe('PERMISSIONS_UNAVAILABLE');
  });

  it.each([
    ['no rbac', undefined],
    ['an invalid rbac', { owner: true }],
  ])('refuses a narrowed service token on a route with %s', async (_label, rbac) => {
    narrowed();
    const request = {
      headers: {},
      log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
      routeOptions: { config: { rbac } },
    } as unknown as FakeRequest;
    const reply = await run(auth_middleware, request);
    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).code).toBe('SERVICE_ROUTE_NOT_ALLOWED');
  });

  describe('narrowed service token (Q)', () => {
    it.each<RuleName>(['ownerNarrowed', 'capabilityNarrowed'])(
      'lets it through a %s route without asking OPA',
      async (rule) => {
        narrowed();
        const reply = await run(auth_middleware, requestOn(rule));
        expect(reply.sendCount).toBe(0);
        expect(queryOpa).not.toHaveBeenCalled();
      },
    );

    it.each<RuleName>(['capability', 'owner', 'access'])(
      'refuses a %s route not marked narrowed_service',
      async (rule) => {
        narrowed();
        const reply = await run(auth_middleware, requestOn(rule));
        expect(reply.statusCode).toBe(403);
        expect(bodyOf(reply)).toEqual({
          code: 'SERVICE_ROUTE_NOT_ALLOWED',
          error: 'Forbidden',
          message: expect.any(String),
        });
      },
    );
  });

  describe('other service caller (S)', () => {
    it.each<RuleName>(['capability', 'owner', 'ownerNarrowed', 'capabilityNarrowed', 'access'])(
      'lets a service token through a %s route without asking OPA',
      async (rule) => {
        service();
        const reply = await run(auth_middleware, requestOn(rule));
        expect(reply.sendCount).toBe(0);
        expect(queryOpa).not.toHaveBeenCalled();
      },
    );

    it('lets an api key through an owner route, acting-org header and all', async () => {
      verifyApiKey.mockResolvedValue({ valid: true, userId: 'u1' });
      rowQueue.push([{ id: 'u1', email: '', name: '', role: 'user' }]);
      const request = requestOn('owner', { 'x-api-key': 'k', 'x-acting-org-id': 'org-1' });
      const reply = await run(auth_middleware, request);
      expect(reply.sendCount).toBe(0);
    });
  });

  describe('cookie session owner (O)', () => {
    it.each<RuleName>(['capability', 'owner', 'ownerNarrowed', 'capabilityNarrowed', 'access'])(
      'lets it through a %s route without asking OPA',
      async (rule) => {
        cookie();
        const reply = await run(auth_middleware, requestOn(rule));
        expect(reply.sendCount).toBe(0);
        expect(queryOpa).not.toHaveBeenCalled();
      },
    );

    it.each<RuleName>(['owner', 'ownerNarrowed'])(
      'refuses an acting-org header on a %s route with 400',
      async (rule) => {
        cookie();
        const reply = await run(auth_middleware, requestOn(rule, { 'x-acting-org-id': 'org-1' }));
        expect(reply.statusCode).toBe(400);
        expect(bodyOf(reply)).toEqual({
          code: 'ACTING_ORG_NOT_ALLOWED',
          error: 'Bad Request',
          message: expect.any(String),
        });
      },
    );

    it.each<RuleName>(['capability', 'capabilityNarrowed', 'access'])(
      'leaves the acting-org header alone on a %s route',
      async (rule) => {
        cookie();
        const reply = await run(auth_middleware, requestOn(rule, { 'x-acting-org-id': 'org-1' }));
        expect(reply.sendCount).toBe(0);
      },
    );
  });
});

describe('subject scope and identity choice', () => {
  const SCOPE = { identity_id: '0190aaaa-0000-7000-8000-00000000000b' };

  function scopedRequest(over: Record<string, unknown> = {}) {
    return {
      headers: {},
      log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
      routeOptions: { config: { rbac: { access: 'signed_in' } } },
      subject_scope: SCOPE,
      identity_choice_pending: true,
      ...over,
    } as unknown as FakeRequest & { subject_scope?: unknown; identity_choice_pending?: unknown };
  }

  it('a subject_scope set before auth is cleared', async () => {
    resolveBrowserSession.mockResolvedValue({ ok: true });
    const request = scopedRequest();

    await run(auth_middleware, request);

    expect(request.subject_scope).toBeUndefined();
  });

  it('service, forwarded and api-key callers never carry subject_scope', async () => {
    verifyApiKey.mockResolvedValueOnce({ valid: true, userId: 'usr_key' });
    const viaKey = scopedRequest({ headers: { 'x-api-key': 'k' } });
    await run(auth_middleware, viaKey);
    expect(viaKey.subject_scope).toBeUndefined();

    vi.mocked(resolveKeycloakSession).mockImplementationOnce(async (req) => {
      Object.assign(req, { user: { id: 'usr_service_1' }, service_client_id: 'aggregator-dpg' });
      return { ok: true };
    });
    const viaService = scopedRequest();
    await run(auth_middleware, viaService);
    expect(viaService.subject_scope).toBeUndefined();
    expect(viaService.identity_choice_pending).toBeUndefined();
  });

  it('a session waiting for an identity choice gets 409 on an ordinary route', async () => {
    resolveBrowserSession.mockImplementationOnce(async (...args: unknown[]) => {
      Object.assign(args[0] as object, { identity_choice_pending: true });
      return { ok: true };
    });

    const reply = await run(auth_middleware, scopedRequest({ identity_choice_pending: undefined }));

    expect(reply.statusCode).toBe(409);
    expect(reply.contentType).toBe('application/problem+json');
    expect(bodyOf(reply).error).toBe('IDENTITY_CHOICE_REQUIRED');
  });

  const childSession = () =>
    resolveBrowserSession.mockImplementationOnce(async (...args: unknown[]) => {
      Object.assign(args[0] as object, { user: { id: 'guardian-1', role: null }, subject_scope: SCOPE });
      return { ok: true };
    });

  it.each([
    ['GET /items', { rbac: { access: 'signed_in' } }],
    ['GET /item/fetch', { rbac: { access: 'signed_in' } }],
    ['an owner route', { rbac: { owner: true, capability: 'profiles.view' } }],
  ])('a child-scoped session gets 403 on %s', async (_name, config) => {
    childSession();

    const reply = await run(auth_middleware, scopedRequest({ subject_scope: undefined, routeOptions: { config } }));

    expect(reply.statusCode).toBe(403);
    expect(reply.contentType).toBe('application/problem+json');
    expect(bodyOf(reply).error).toBe('SESSION_SCOPE_NOT_ALLOWED');
  });

  it('scoped session on a legacy route is 403', async () => {
    childSession();

    const reply = await run(
      auth_middleware,
      scopedRequest({
        subject_scope: undefined,
        url: '/api/v1/item/update',
        routeOptions: { url: '/api/v1/item/update', config: { rbac: { access: 'signed_in' } } },
      }),
    );

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).error).toBe('SESSION_SCOPE_NOT_ALLOWED');
  });

  it('a child-scoped session reaches a route marked subject_scope_allowed', async () => {
    childSession();

    const reply = await run(
      auth_middleware,
      scopedRequest({
        subject_scope: undefined,
        routeOptions: { config: { rbac: { access: 'signed_in' }, subject_scope_allowed: true } },
      }),
    );

    expect(reply.sendCount).toBe(0);
  });

  it('a session waiting for an identity choice reaches a route marked identity_choice_allowed', async () => {
    resolveBrowserSession.mockImplementationOnce(async (...args: unknown[]) => {
      Object.assign(args[0] as object, { identity_choice_pending: true });
      return { ok: true };
    });

    const reply = await run(
      auth_middleware,
      scopedRequest({
        identity_choice_pending: undefined,
        routeOptions: { config: { rbac: { access: 'signed_in' }, identity_choice_allowed: true } },
      }),
    );

    expect(reply.sendCount).toBe(0);
  });
});
