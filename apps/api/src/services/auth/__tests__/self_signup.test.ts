import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

/**
 * Self-signup under Keycloak. The gates matter most: a gated instance must not
 * create anything, and no local `user` row may be written before the person has
 * proved they own the identifier via OTP.
 */

// Accounts are reached only through the account store; its lookups normalise
// and hash, which its own integration test covers.
const store = vi.hoisted(() => ({
  findAccountByEmail: vi.fn(),
  findAccountByPhone: vi.fn(),
  createAccount: vi.fn(),
}));
vi.mock('@/services/accounts/account_store', () => store);

const redisState = { counts: new Map<string, number>(), error: null as unknown };
const redisSet = vi.fn(async (..._args: unknown[]) => 'OK');
vi.mock('@api/db/secondary/redis', () => ({
  redis: {
    set: (...args: unknown[]) => redisSet(...args),
    incr: async (key: string) => {
      if (redisState.error) throw redisState.error;
      const next = (redisState.counts.get(key) ?? 0) + 1;
      redisState.counts.set(key, next);
      return next;
    },
    expire: async () => 1,
  },
}));

const mockAuthConfig = {
  keycloak_enabled: true,
  allow_self_signup: true,
  login_channels: ['phone', 'email'] as Array<'phone' | 'email'>,
};
const mockKeycloakConfig = {
  internal_base_url: 'http://keycloak:8080',
  realm: 'bluedots',
  api_client_id: 'signals-api',
  api_client_secret: 'shh' as string | undefined,
};
const mockApiConfig = {
  served_domains: [{ domain: 'student' }, { domain: 'employer' }],
  minor_sessions_enabled: false,
};
vi.mock('@/config', () => ({
  apiConfig: mockApiConfig,
  authConfig: mockAuthConfig,
  keycloakConfig: mockKeycloakConfig,
}));

const findByEmail = vi.fn(async () => [] as Array<{ id: string }>);
const findByPhone = vi.fn(async () => [] as Array<{ id: string }>);
type Rep = {
  id: string;
  email?: string;
  emailVerified: boolean;
  attributes: Record<string, string[]>;
};
const createUserPreservingId =
  vi.fn<(user: Rep) => Promise<{ kind: string; detail?: string }>>();
const attributesWillPersist = vi.fn(async (_attribute: string) => true);

vi.mock('@/services/auth/keycloak_admin', () => ({
  KeycloakAdminClient: class {
    findByEmail = findByEmail;
    findByPhone = findByPhone;
    createUserPreservingId = createUserPreservingId;
    attributesWillPersist = attributesWillPersist;
  },
}));

// A realm user left marked by an expired minor sign-up; minor_link.test.ts covers the rule.
const releaseStrayMinorSignupMark = vi.fn(async (_sub: string) => false);
vi.mock('@/services/auth/minor_link', () => ({
  releaseStrayMinorSignupMark: (sub: string) => releaseStrayMinorSignupMark(sub),
}));

const { selfSignup, resetSelfSignupState } = await import('../self_signup.js');

const makeLog = () =>
  ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }) as unknown as FastifyBaseLogger;

const INPUT = { name: 'Asha Rao', email: 'asha@example.org', clientIp: '10.0.0.1' };

beforeEach(() => {
  resetSelfSignupState();
  store.findAccountByEmail.mockReset().mockResolvedValue(null);
  store.findAccountByPhone.mockReset().mockResolvedValue(null);
  store.createAccount.mockReset();
  redisState.counts.clear();
  redisState.error = null;
  mockAuthConfig.keycloak_enabled = true;
  mockAuthConfig.allow_self_signup = true;
  mockAuthConfig.login_channels = ['phone', 'email'];
  mockKeycloakConfig.api_client_secret = 'shh';
  mockApiConfig.served_domains = [{ domain: 'student' }, { domain: 'employer' }];
  findByEmail.mockReset().mockResolvedValue([]);
  findByPhone.mockReset().mockResolvedValue([]);
  createUserPreservingId.mockReset().mockResolvedValue({ kind: 'created' });
  attributesWillPersist.mockReset().mockResolvedValue(true);
  releaseStrayMinorSignupMark.mockReset().mockResolvedValue(false);
  redisSet.mockClear();
  mockApiConfig.minor_sessions_enabled = false;
});

describe('gates', () => {
  it('refuses when self-signup is gated (R2)', async () => {
    mockAuthConfig.allow_self_signup = false;

    const result = await selfSignup(INPUT, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SELF_SIGNUP_DISABLED');
    expect(createUserPreservingId).not.toHaveBeenCalled();
  });

  it('refuses on a better-auth instance — the old flow owns signup there', async () => {
    mockAuthConfig.keycloak_enabled = false;

    const result = await selfSignup(INPUT, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SIGNUP_NOT_AVAILABLE');
  });

  it('refuses with no identifier', async () => {
    const result = await selfSignup({ name: 'Asha' }, makeLog());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NO_IDENTIFIER');
  });

  it('refuses an identifier on a disabled channel', async () => {
    mockAuthConfig.login_channels = ['phone'];

    const result = await selfSignup(INPUT, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LOGIN_CHANNEL_DISABLED');
    expect(createUserPreservingId).not.toHaveBeenCalled();
  });

  it('refuses when no admin secret is configured', async () => {
    mockKeycloakConfig.api_client_secret = undefined;

    const result = await selfSignup(INPUT, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SIGNUP_NOT_AVAILABLE');
  });
});

describe('creating the identity', () => {
  it('creates a Keycloak user and NO local user row', async () => {
    // The local mirror is created at first login, once OTP has proved the person
    // owns the identifier. An abandoned signup must leave no signals user.
    const result = await selfSignup(INPUT, makeLog());

    expect(result).toEqual({ ok: true, alreadyRegistered: false });
    expect(createUserPreservingId).toHaveBeenCalledOnce();
    expect(store.createAccount).not.toHaveBeenCalled();
  });

  it('mints a UUID that will become the local user.id', async () => {
    await selfSignup(INPUT, makeLog());

    const [rep] = createUserPreservingId.mock.calls[0];
    expect(rep.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('marks the identifier unverified — OTP login is what verifies it', async () => {
    await selfSignup({ ...INPUT, phoneNumber: '+919876500001' }, makeLog());

    const [rep] = createUserPreservingId.mock.calls[0];
    expect(rep.emailVerified).toBe(false);
    expect(rep.attributes.phoneNumberVerified).toEqual(['false']);
  });

  it('normalises the email before creating', async () => {
    await selfSignup({ ...INPUT, email: '  Asha@Example.ORG ' }, makeLog());

    const [rep] = createUserPreservingId.mock.calls[0];
    expect(rep.email).toBe('asha@example.org');
  });

  it('goes through the id-preserving path, never plain create', async () => {
    await selfSignup(INPUT, makeLog());
    // createUser (POST /users) is not even stubbed — using it would throw.
    expect(createUserPreservingId).toHaveBeenCalled();
  });
});

describe('existing identifiers — never duplicate a person', () => {
  it('reports alreadyRegistered when a local signals account holds the email', async () => {
    store.findAccountByEmail.mockResolvedValue({ id: 'existing-local-id' });

    const result = await selfSignup(INPUT, makeLog());

    expect(result).toEqual({ ok: true, alreadyRegistered: true });
    expect(store.findAccountByEmail).toHaveBeenCalledWith('asha@example.org');
    expect(createUserPreservingId).not.toHaveBeenCalled();
  });

  it('identifierAlreadyKnown finds an existing phone in any format', async () => {
    // The store normalises to E.164 before hashing, so the typed form reaches
    // it as typed and still finds the account stored as +919876543210.
    store.findAccountByPhone.mockImplementation(async (raw: string) =>
      raw.replace(/\s/g, '') === '9876543210' ? { id: 'existing-local-id' } : null
    );

    const result = await selfSignup(
      { name: 'Asha Rao', phoneNumber: ' 98765 43210 ', clientIp: '10.0.0.1' },
      makeLog()
    );

    expect(result).toEqual({ ok: true, alreadyRegistered: true });
    expect(store.findAccountByPhone).toHaveBeenCalledWith('98765 43210');
    expect(store.findAccountByEmail).not.toHaveBeenCalled();
  });

  it('reports alreadyRegistered when the realm already holds it', async () => {
    // e.g. an aggregator user in the shared realm, or an earlier signup that
    // never completed its first login.
    findByEmail.mockResolvedValue([{ id: 'kc-user' }]);

    const result = await selfSignup(INPUT, makeLog());

    expect(result).toEqual({ ok: true, alreadyRegistered: true });
    expect(createUserPreservingId).not.toHaveBeenCalled();
  });

  it("takes over a realm user left by an expired minor sign-up: the mark is cleared and the age parked", async () => {
    findByPhone.mockResolvedValue([{ id: 'stray' }]);
    releaseStrayMinorSignupMark.mockResolvedValue(true);

    const result = await selfSignup(
      { name: 'Ravi', phoneNumber: '+919876543210', age: 15, clientIp: '10.0.0.1' },
      makeLog()
    );

    expect(result).toEqual({ ok: true, alreadyRegistered: false });
    expect(releaseStrayMinorSignupMark).toHaveBeenCalledWith('stray');
    expect(createUserPreservingId).not.toHaveBeenCalled();
    // The age reaches provisioning, so a minor still lands in the minor flow.
    expect(redisSet.mock.calls.some((call) => String(call[1]).includes('"age":15'))).toBe(true);
  });

  it('keeps answering alreadyRegistered when the realm user is not released', async () => {
    findByPhone.mockResolvedValue([{ id: 'in-use' }]);

    const result = await selfSignup({ name: 'Ravi', phoneNumber: '+919876543210', clientIp: '10.0.0.1' }, makeLog());

    expect(result).toEqual({ ok: true, alreadyRegistered: true });
    expect(releaseStrayMinorSignupMark).toHaveBeenCalledWith('in-use');
  });

  it('never releases when the email and phone belong to different realm users', async () => {
    findByEmail.mockResolvedValue([{ id: 'one' }]);
    findByPhone.mockResolvedValue([{ id: 'two' }]);

    const result = await selfSignup({ ...INPUT, phoneNumber: '+919876543210' }, makeLog());

    expect(result).toEqual({ ok: true, alreadyRegistered: true });
    expect(releaseStrayMinorSignupMark).not.toHaveBeenCalled();
  });

  it('fails closed when the mark cannot be checked', async () => {
    findByPhone.mockResolvedValue([{ id: 'stray' }]);
    releaseStrayMinorSignupMark.mockRejectedValue(new Error('keycloak down'));

    const result = await selfSignup({ name: 'Ravi', phoneNumber: '+919876543210', clientIp: '10.0.0.1' }, makeLog());

    expect(result).toMatchObject({ ok: false, code: 'SIGNUP_FAILED' });
  });

  it('treats a create-time conflict as already registered when a re-check finds the identifier', async () => {
    // The honest race: someone claimed the identifier between the pre-check and
    // the create.
    createUserPreservingId.mockResolvedValue({ kind: 'conflict', detail: 'taken' });
    findByEmail.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'kc-racer' }]);

    const result = await selfSignup(INPUT, makeLog());

    expect(result).toEqual({ ok: true, alreadyRegistered: true });
  });

  it('reports SIGNUP_FAILED when the identity was neither created nor found', async () => {
    // Answering `alreadyRegistered` here is the "sign-up says registered /
    // sign-in says no such user" dead-end this migration exists to remove: the
    // person is told to log in to an account that does not exist, with no way out.
    createUserPreservingId.mockResolvedValue({ kind: 'conflict', detail: 'partialImport added=0' });
    const log = makeLog();

    const result = await selfSignup(INPUT, log);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SIGNUP_FAILED');
    expect(log.error).toHaveBeenCalled();
  });
});

describe('domain and age validation', () => {
  it('refuses a domain this instance does not serve', async () => {
    // A real authorization check, not input hygiene: `domains` gates profile
    // creation downstream (user_domains.ts).
    const result = await selfSignup({ ...INPUT, domain: 'astronaut' }, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('DOMAIN_NOT_SERVED');
    expect(createUserPreservingId).not.toHaveBeenCalled();
  });

  it('accepts a served domain', async () => {
    const result = await selfSignup({ ...INPUT, domain: 'student' }, makeLog());

    expect(result).toEqual({ ok: true, alreadyRegistered: false });
  });

  it.each([-1, 121, 12.5])('refuses age %s', async (age) => {
    const result = await selfSignup({ ...INPUT, age }, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('INVALID_AGE');
    expect(createUserPreservingId).not.toHaveBeenCalled();
  });

  it('accepts an age within range', async () => {
    const result = await selfSignup({ ...INPUT, age: 17 }, makeLog());
    expect(result.ok).toBe(true);
  });

  it('with minor sessions off, a minor age is parked as before', async () => {
    const result = await selfSignup({ ...INPUT, age: 15 }, makeLog());
    expect(result.ok).toBe(true);
    expect(redisSet.mock.calls.some((call) => String(call[1]).includes('"age":15'))).toBe(true);
  });

  it('a minor age is USE_MINOR_SIGNUP and never parked', async () => {
    mockApiConfig.minor_sessions_enabled = true;

    const result = await selfSignup({ ...INPUT, age: 17 }, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('USE_MINOR_SIGNUP');
    // isMinor counts 18 as a minor, so the copy must not say "under 18".
    expect(result.message).toContain('18 or under');
    expect(createUserPreservingId).not.toHaveBeenCalled();
    expect(findByEmail).not.toHaveBeenCalled();
    expect(redisSet.mock.calls.some((call) => String(call[1]).includes('"age"'))).toBe(false);
  });

  it('with minor sessions on, an adult age is still parked', async () => {
    mockApiConfig.minor_sessions_enabled = true;
    const result = await selfSignup({ ...INPUT, age: 19 }, makeLog());
    expect(result.ok).toBe(true);
    expect(redisSet.mock.calls.some((call) => String(call[1]).includes('"age":19'))).toBe(true);
  });
});

describe('phone attributes must actually persist', () => {
  it('refuses a phone signup when the realm drops the phoneNumber attribute', async () => {
    // Otherwise the account is created and can never receive an OTP — the same
    // false green the migration script already guards against.
    attributesWillPersist.mockResolvedValue(false);
    const log = makeLog();

    const result = await selfSignup(
      { name: 'Asha', phoneNumber: '+919876500001', clientIp: '10.0.0.1' },
      log
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SIGNUP_NOT_AVAILABLE');
    expect(createUserPreservingId).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalled();
  });

  it('does not probe the realm profile for an email-only signup', async () => {
    await selfSignup(INPUT, makeLog());

    expect(attributesWillPersist).not.toHaveBeenCalled();
    expect(createUserPreservingId).toHaveBeenCalled();
  });

  it('probes once per process, not once per signup', async () => {
    await selfSignup({ name: 'A', phoneNumber: '+919876500001' }, makeLog());
    await selfSignup({ name: 'B', phoneNumber: '+919876500002' }, makeLog());

    expect(attributesWillPersist).toHaveBeenCalledOnce();
  });
});

describe('rate limiting', () => {
  it('blocks an eleventh attempt on the same identifier', async () => {
    for (let i = 0; i < 10; i += 1) {
      expect((await selfSignup(INPUT, makeLog())).ok).toBe(true);
    }

    const result = await selfSignup(INPUT, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SIGNUP_RATE_LIMITED');
  });

  it('blocks bulk signup from one IP across different identifiers', async () => {
    for (let i = 0; i < 10; i += 1) {
      await selfSignup({ ...INPUT, email: `user${i}@example.org` }, makeLog());
    }

    const result = await selfSignup(
      { ...INPUT, email: 'user-eleven@example.org' },
      makeLog()
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SIGNUP_RATE_LIMITED');
  });

  it('fails OPEN when Redis is down — an outage must not block signup', async () => {
    redisState.error = new Error('redis down');
    const log = makeLog();

    const result = await selfSignup(INPUT, log);

    expect(result.ok).toBe(true);
    expect(log.error).toHaveBeenCalled();
  });
});

describe('failures', () => {
  it('reports a database failure as SIGNUP_FAILED', async () => {
    store.findAccountByEmail.mockRejectedValue(new Error('connection reset'));

    const result = await selfSignup(INPUT, makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SIGNUP_FAILED');
  });
});
