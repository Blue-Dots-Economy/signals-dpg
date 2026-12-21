import { describe, it, expect, vi, beforeEach } from 'vitest';

// --- mocks (hoisted) -------------------------------------------------------
// `user_domains` only exports the plugin, so the handlers are reached by
// registering the plugin against a fake fastify and pulling the routes back
// out. GET reads the account; POST appends through `appendUserDomain`.
const { state, appendUserDomain, auth_middleware_if_enabled } = vi.hoisted(() => ({
  state: {
    failWith: null as Error | null,
    /** The account `findAccountById` returns; null means no such account. */
    account: null as { domains: string[] | null } | null,
  },
  appendUserDomain: vi.fn(async (..._a: unknown[]): Promise<string[] | null> => ['student']),
  // Params declared so the spread-through in the vi.mock factory below
  // typechecks; vi.fn(async () => {}) infers a zero-arg signature.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  auth_middleware_if_enabled: vi.fn(async (..._a: any[]) => {}),
}));

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));

vi.mock('@/services/accounts/account_store', () => ({
  findAccountById: async () => {
    if (state.failWith) throw state.failWith;
    return state.account;
  },
}));

vi.mock('@/services/items/single_domain_lock', () => ({
  appendUserDomain: (...a: unknown[]) => appendUserDomain(...a),
}));

vi.mock('@api/plugins/auth/auth_middleware', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  auth_middleware_if_enabled: (...a: any[]) => auth_middleware_if_enabled(...a),
}));

vi.mock('@dpg/schemas', () => {
  const leaf = { min: () => leaf, max: () => leaf };
  return {
    default: {
      object: (shape: unknown) => ({ shape }),
      array: () => leaf,
      string: () => leaf,
    },
  };
});

// SS-3 (#640): the route now tags the user from the binding's default
// aggregator once their domain is decided. Mocked so this stays a unit test —
// the real module reaches served_domain_guard → network config.
const tagUserForDomain = vi.fn(async () => null);
vi.mock('@/services/aggregator/default_aggregator', () => ({
  tagUserForDomain: (...args: unknown[]) => tagUserForDomain(...(args as [])),
}));

vi.mock('@/config', () => ({
  apiConfig: {
    served_domains: [{ domain: 'student' }, { domain: 'mentor' }],
  },
}));

import { user_domains } from '../user_domains';

interface FakeReply {
  statusCode: number;
  body: unknown;
  code(c: number): FakeReply;
  send(b: unknown): FakeReply;
}

function makeReply(): FakeReply {
  return {
    statusCode: 0,
    body: undefined,
    code(c) {
      this.statusCode = c;
      return this;
    },
    send(b) {
      this.body = b;
      return this;
    },
  };
}

interface FakeRoute {
  url: string;
  method: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  preHandler?: (...a: any[]) => unknown;
  schema?: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: any;
}

const routes: FakeRoute[] = [];

async function loadRoutes() {
  routes.length = 0;
  const fakeFastify = {
    route: (opts: FakeRoute) => {
      routes.push(opts);
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await user_domains(fakeFastify as any, {} as any);
}

function routeFor(method: string): FakeRoute {
  const found = routes.find((r) => r.method === method);
  if (!found) throw new Error(`no ${method} /domains route registered`);
  return found;
}

const log = { error: vi.fn() };

function call(method: string, req: Record<string, unknown>) {
  const reply = makeReply();
  return routeFor(method)
    .handler({ log, ...req }, reply)
    .then(() => reply);
}

beforeEach(async () => {
  state.failWith = null;
  state.account = null;
  vi.clearAllMocks();
  await loadRoutes();
});

describe('user_domains plugin registration', () => {
  it('registers GET and POST /domains, both behind auth', async () => {
    expect(routes).toHaveLength(2);
    expect(routes.map((r) => `${r.method} ${r.url}`).sort()).toEqual([
      'GET /domains',
      'POST /domains',
    ]);
    for (const route of routes) {
      // The preHandler must be wired per-route: this group file has no
      // group-level auth hook, so a missing preHandler means unauthenticated.
      expect(typeof route.preHandler).toBe('function');
      expect(route.schema?.tags).toEqual(['user']);
    }
  });

  it('the registered preHandler is the shared auth middleware', async () => {
    await routeFor('GET').preHandler?.({}, {});
    expect(auth_middleware_if_enabled).toHaveBeenCalledTimes(1);
  });

  it('only the POST route declares a request body schema', async () => {
    expect(routeFor('GET').schema?.body).toBeUndefined();
    expect(routeFor('POST').schema?.body).toBeDefined();
  });
});

describe('GET /domains', () => {
  it('401 UNAUTHORIZED when there is no authenticated user', async () => {
    const reply = await call('GET', { user: undefined });

    expect(reply.statusCode).toBe(401);
    expect(reply.body).toEqual({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required',
    });
  });

  it('returns the stored domains for the current user', async () => {
    state.account = { domains: ['student', 'mentor'] };

    const reply = await call('GET', { user: { id: 'u1' } });

    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ domains: ['student', 'mentor'] });
  });

  it('returns an empty array when the column is null', async () => {
    state.account = { domains: null };

    const reply = await call('GET', { user: { id: 'u1' } });

    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ domains: [] });
  });

  it('returns an empty array when no user row is found', async () => {

    const reply = await call('GET', { user: { id: 'ghost' } });

    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ domains: [] });
  });

  it('propagates a failing read (the route has no try/catch)', async () => {
    state.failWith = new Error('db down');

    await expect(call('GET', { user: { id: 'u1' } })).rejects.toThrow('db down');
  });
});

describe('POST /domains', () => {
  it('401 UNAUTHORIZED when there is no authenticated user', async () => {
    const reply = await call('POST', { user: undefined, body: { domains: ['student'] } });

    expect(reply.statusCode).toBe(401);
    expect((reply.body as { error: string }).error).toBe('UNAUTHORIZED');
    expect(appendUserDomain).not.toHaveBeenCalled();
  });

  it('400 UNSERVED_DOMAIN for a domain this instance does not serve', async () => {
    const reply = await call('POST', {
      user: { id: 'u1' },
      body: { domains: ['martian'] },
    });

    expect(reply.statusCode).toBe(400);
    expect(reply.body).toEqual({
      error: 'UNSERVED_DOMAIN',
      message: 'Not served: martian',
    });
    // Nothing may be written — an arbitrary string would poison the picker.
    expect(appendUserDomain).not.toHaveBeenCalled();
  });

  it('lists every unserved domain and rejects the whole request', async () => {
    const reply = await call('POST', {
      user: { id: 'u1' },
      body: { domains: ['student', 'martian', 'venusian'] },
    });

    expect(reply.statusCode).toBe(400);
    expect((reply.body as { message: string }).message).toBe('Not served: martian, venusian');
    expect(appendUserDomain).not.toHaveBeenCalled();
  });

  it('appends the domain for the caller and returns every declared domain', async () => {
    appendUserDomain.mockResolvedValueOnce(['student', 'mentor']);

    const reply = await call('POST', { user: { id: 'u1' }, body: { domains: ['mentor'] } });

    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ domains: ['student', 'mentor'] });
    expect(appendUserDomain).toHaveBeenCalledWith(expect.anything(), 'u1', 'mentor', 'account:u1');
  });

  it('a missing user row answers with the requested domain', async () => {
    appendUserDomain.mockResolvedValueOnce(null);

    const reply = await call('POST', { user: { id: 'gone' }, body: { domains: ['student'] } });

    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ domains: ['student'] });
    expect(tagUserForDomain).not.toHaveBeenCalled();
  });

  it('propagates a failing write (the route has no try/catch)', async () => {
    appendUserDomain.mockRejectedValueOnce(new Error('db down'));

    await expect(
      call('POST', { user: { id: 'u1' }, body: { domains: ['student'] } }),
    ).rejects.toThrow('db down');
  });
});

describe('POST /user/domains — default-aggregator tagging (SS-3, #640)', () => {
  // The user's domain is decided here, so this is the user-level moment the
  // default aggregator can own them — not on every later profile write.
  it('tags the user for the domain it declares', async () => {
    const reply = await call('POST', {
      user: { id: 'u1' },
      body: { domains: ['student'] },
    });
    expect(reply.statusCode).toBe(200);
    expect(tagUserForDomain).toHaveBeenCalledTimes(1);
    expect(tagUserForDomain).toHaveBeenCalledWith(expect.anything(), 'u1', 'student', 'account:u1');
  });

  // A tagging failure must not fail the domain write the client is waiting on.
  it('still returns 200 when tagging throws', async () => {
    tagUserForDomain.mockRejectedValueOnce(new Error('boom'));
    const reply = await call('POST', {
      user: { id: 'u1' },
      body: { domains: ['student'] },
    });
    expect(reply.statusCode).toBe(200);
  });
});
