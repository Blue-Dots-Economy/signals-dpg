import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

/**
 * Client-credentials service auth (§5). The properties that matter:
 * the allowlist is enforced, the client→service-user mapping is by slug, and
 * every failure mode fails closed rather than binding to the wrong identity.
 */

const dbState = {
  rows: [] as unknown[],
  selectError: null as unknown,
};

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: function innerJoin() {
          return this;
        },
        where: async () => {
          if (dbState.selectError) throw dbState.selectError;
          return dbState.rows;
        },
      }),
    }),
  },
}));

// The account and its name are read through the account store only.
const store = vi.hoisted(() => ({
  findAccountById: vi.fn(),
  readContact: vi.fn(),
}));
vi.mock('@/services/accounts/account_store', () => store);

const mockKeycloakConfig = {
  service_client_ids: ['aggregator-dpg', 'voice-dpg'],
  session_client_ids: ['signals-ui', 'signals-api'],
};

vi.mock('@/config', () => ({ keycloakConfig: mockKeycloakConfig }));

const { resolveServiceAccount, serviceClientId } = await import('../service_account.js');

const makeLog = () =>
  ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }) as unknown as FastifyBaseLogger;

function claims(overrides: Record<string, unknown> = {}) {
  return {
    sub: 'service-account-sub',
    iss: 'http://kc/realms/bluedots',
    aud: ['account'],
    azp: 'aggregator-dpg',
    exp: 9999999999,
    client_id: 'aggregator-dpg',
    preferred_username: 'service-account-aggregator-dpg',
    ...overrides,
  } as Parameters<typeof resolveServiceAccount>[0];
}

const SERVICE_ID = '01920000-0000-7000-8000-000000000001';
const SERVICE_ROW = { userId: SERVICE_ID, orgType: 'network_service' };

/** Service accounts in the store: id → role. */
const accounts = new Map<string, string | null>();

beforeEach(() => {
  dbState.rows = [];
  dbState.selectError = null;
  accounts.clear();
  accounts.set(SERVICE_ID, null);
  store.findAccountById.mockReset().mockImplementation(async (id: string) =>
    accounts.has(id) ? { id, accountType: 'service', role: accounts.get(id) ?? null } : null
  );
  store.readContact.mockReset().mockImplementation(async (id: string) => ({
    name: id === SERVICE_ID ? 'aggregator-dpg' : 'voice-dpg',
    email: null,
    phone: null,
    emailVerified: false,
    phoneVerified: false,
  }));
  mockKeycloakConfig.service_client_ids = ['aggregator-dpg', 'voice-dpg'];
});

describe('serviceClientId', () => {
  it('prefers the client_id claim', () => {
    expect(serviceClientId(claims())).toBe('aggregator-dpg');
  });

  it('falls back to azp', () => {
    expect(serviceClientId(claims({ client_id: undefined }))).toBe('aggregator-dpg');
  });

  it('derives from the service-account username as a last resort', () => {
    expect(
      serviceClientId(
        claims({
          client_id: undefined,
          azp: undefined,
          preferred_username: 'service-account-voice-dpg',
        })
      )
    ).toBe('voice-dpg');
  });

  it('returns null when the token names no client at all', () => {
    expect(
      serviceClientId(
        claims({ client_id: undefined, azp: undefined, preferred_username: undefined })
      )
    ).toBeNull();
  });
});

describe('resolveServiceAccount', () => {
  it('resolves an allowlisted client to its seeded service user', async () => {
    dbState.rows = [SERVICE_ROW];

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Same shape as the apikey path produced, so acting_org and every admin
    // route downstream cannot tell which credential was used.
    // A service account has no contact, so no email.
    expect(result.user).toEqual({
      id: SERVICE_ID,
      email: '',
      name: 'aggregator-dpg',
      role: null,
    });
    expect(store.findAccountById).toHaveBeenCalledWith(SERVICE_ID);
  });

  it('carries the account role from users.role', async () => {
    dbState.rows = [SERVICE_ROW];
    accounts.set(SERVICE_ID, 'admin');

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.role).toBe('admin');
  });

  it('reports a service account with no stored name as an empty name', async () => {
    dbState.rows = [SERVICE_ROW];
    store.readContact.mockResolvedValue({
      name: null,
      email: null,
      phone: null,
      emailVerified: false,
      phoneVerified: false,
    });

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.name).toBe('');
  });

  it('fails closed when the service member names no account', async () => {
    dbState.rows = [{ ...SERVICE_ROW, userId: 'usr_gone' }];
    const log = makeLog();

    const result = await resolveServiceAccount(claims(), log);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_ACCOUNT_NOT_PROVISIONED');
    expect(log.error).toHaveBeenCalled();
  });

  it('skips a service member with no account and binds to the one that has one', async () => {
    dbState.rows = [{ ...SERVICE_ROW, userId: 'usr_gone' }, SERVICE_ROW];

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.id).toBe(SERVICE_ID);
  });

  it('reports an account-store failure as SERVICE_ACCOUNT_LOOKUP_FAILED', async () => {
    dbState.rows = [SERVICE_ROW];
    store.findAccountById.mockRejectedValue(new Error('connection reset'));

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_ACCOUNT_LOOKUP_FAILED');
  });

  it('rejects a client that is not on the service allowlist', async () => {
    dbState.rows = [SERVICE_ROW];
    mockKeycloakConfig.service_client_ids = ['voice-dpg'];

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_CLIENT_NOT_ALLOWED');
  });

  it('rejects every client when the allowlist is empty (the default)', async () => {
    // Service auth stays on x-api-key until an operator names the clients.
    dbState.rows = [SERVICE_ROW];
    mockKeycloakConfig.service_client_ids = [];

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_CLIENT_NOT_ALLOWED');
  });

  it("rejects signals' own admin service account", async () => {
    // signals-api holds realm-management roles for provisioning; it is not an
    // integrating DPG and must not be able to call the service path.
    dbState.rows = [SERVICE_ROW];

    const result = await resolveServiceAccount(
      claims({ client_id: 'signals-api', azp: 'signals-api' }),
      makeLog()
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_CLIENT_NOT_ALLOWED');
  });

  it('rejects a token that names no client', async () => {
    const result = await resolveServiceAccount(
      claims({ client_id: undefined, azp: undefined, preferred_username: undefined }),
      makeLog()
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_CLIENT_UNKNOWN');
  });

  it('fails closed when no service user is seeded for the client', async () => {
    dbState.rows = [];
    const log = makeLog();

    const result = await resolveServiceAccount(claims(), log);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_ACCOUNT_NOT_PROVISIONED');
    // The operator needs to know the slug convention was not met.
    expect(log.error).toHaveBeenCalled();
  });

  it('rejects when the matching org is not a service org type', async () => {
    // A slug collision with, say, a participant-facing org must not hand out a
    // service identity.
    dbState.rows = [{ ...SERVICE_ROW, orgType: 'something_else' }];

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_ACCOUNT_NOT_PROVISIONED');
  });

  it('rejects when the org carries no type at all', async () => {
    dbState.rows = [{ ...SERVICE_ROW, orgType: null }];

    const result = await resolveServiceAccount(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_ACCOUNT_NOT_PROVISIONED');
  });

  it('reports a database failure distinctly from a missing account', async () => {
    dbState.selectError = new Error('connection reset');
    const log = makeLog();

    const result = await resolveServiceAccount(claims(), log);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVICE_ACCOUNT_LOOKUP_FAILED');
    expect(log.error).toHaveBeenCalled();
  });

  it('accepts the other seeded integrating DPG', async () => {
    // The Keycloak client is still `voice-dpg`; what #518 changed is the org
    // behind it, which is a `network_service` like every other service org.
    const voiceId = '01920000-0000-7000-8000-000000000002';
    accounts.set(voiceId, null);
    dbState.rows = [{ userId: voiceId, orgType: 'network_service' }];

    const result = await resolveServiceAccount(
      claims({ client_id: 'voice-dpg', azp: 'voice-dpg' }),
      makeLog()
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.id).toBe(voiceId);
    expect(result.user.name).toBe('voice-dpg');
    // The one field that still distinguishes this DPG from aggregator-dpg now
    // that both orgs are `network_service` (#518).
    expect(result.client_id).toBe('voice-dpg');
  });
});
