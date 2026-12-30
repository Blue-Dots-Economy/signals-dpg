import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect, QueryBuilder } from 'drizzle-orm/pg-core';

// --- mocks (hoisted) -------------------------------------------------------
// The handler runs THREE queries per successful request, in this order:
//   1. count(*)  — awaited directly off `.where(...)`
//   2. page rows — `.where(...).orderBy(...).limit(...).offset(...)`
//   3. items     — awaited directly off `.where(...)` (resolveItemNames)
// so a single FIFO result queue is enough, and `dbState.calls` records the
// where/orderBy/limit/offset of each so the filter permutations can be asserted.
const { dbState, getNetworkConfigById, decryptItemPrivate, findAccountById, isOrgMember, holdsGuardianDomainProfile, minorItemIds } = vi.hoisted(() => ({
  dbState: {
    queue: [] as unknown[][],
    calls: [] as Array<{
      where: unknown;
      orderBy?: unknown[];
      limit?: number;
      offset?: number;
    }>,
    // Resettable failure flag — never monkey-patch the queue, an override
    // there would leak into every later test in the file.
    failWith: null as Error | null,
    // 1-based query index to fail at; null = fail every query.
    failAtCall: null as number | null,
  },
  getNetworkConfigById: vi.fn(),
  decryptItemPrivate: vi.fn(),
  findAccountById: vi.fn(),
  isOrgMember: vi.fn(),
  holdsGuardianDomainProfile: vi.fn(),
  minorItemIds: vi.fn(),
}));

vi.mock('../_resolve_service_participant.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_resolve_service_participant.js')>()),
  is_org_member: (user_id: string, org_id: string) => isOrgMember(user_id, org_id),
  holds_guardian_domain_profile: (user_id: string) => holdsGuardianDomainProfile(user_id),
}));

vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware_if_enabled: async () => {},
}));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const next = (n: number) => {
    if (
      dbState.failWith &&
      (dbState.failAtCall === null || dbState.failAtCall === n)
    ) {
      return Promise.reject(dbState.failWith);
    }
    return Promise.resolve(dbState.queue.shift() ?? []);
  };
  return {
    db: {
      // The adult-profile condition is a subquery, built but never run on its own.
      select: (fields?: Record<string, SQL>) => fields && 'one' in fields ? new QueryBuilder().select(fields) : ({
        from: () => ({
          where: (where: unknown) => {
            const call: {
              where: unknown;
              orderBy?: unknown[];
              limit?: number;
              offset?: number;
            } = { where };
            dbState.calls.push(call);
            const n = dbState.calls.length;
            // Thenable: some queries are awaited straight off `.where(...)`,
            // the page query chains orderBy/limit/offset. BOTH callbacks must
            // be forwarded — dropping `rej` hangs a rejected await.
            return {
              then: (
                res: (v: unknown) => unknown,
                rej?: (e: unknown) => unknown,
              ) => next(n).then(res, rej),
              // `.where(...).limit(1)` with no orderBy — the #439 item_id
              // ownership pre-check.
              limit: (l: number) => {
                call.limit = l;
                return next(n);
              },
              orderBy: (...ob: unknown[]) => {
                call.orderBy = ob;
                return {
                  // Enriched path: every matching row, no LIMIT/OFFSET.
                  then: (
                    res: (v: unknown) => unknown,
                    rej?: (e: unknown) => unknown,
                  ) => next(n).then(res, rej),
                  limit: (l: number) => {
                    call.limit = l;
                    return {
                      offset: (o: number) => {
                        call.offset = o;
                        return next(n);
                      },
                    };
                  },
                };
              },
            };
          },
        }),
      }),
    },
  };
});

// The saved-view counts service has its own tests (grouped query); here only
// its wiring into the response is asserted.
const countScopedActionsForViews = vi.fn(async () => ({ all: 5, needs_response: 2, ready_to_export: 1, sent: 3 }));
vi.mock('@/services/actions/owned_action_counts', () => ({
  countScopedActionsForViews: (...a: unknown[]) => countScopedActionsForViews(...(a as [])),
}));

vi.mock('@/network_configs', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getNetworkConfigById: (...a: any[]) => getNetworkConfigById(...a),
}));

vi.mock('@/utils/item_decrypt', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  decryptItemPrivate: (...a: any[]) => decryptItemPrivate(...a),
}));

vi.mock('@/services/accounts/account_store', () => ({
  findAccountById: (id: string) => findAccountById(id),
}));

vi.mock('@/services/minor_profile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/minor_profile')>()),
  minorItemIds: (ids: string[]) => minorItemIds(ids),
}));

import { fetch_actions } from '../fetch_actions';
import { minorBirthYearFloor } from '@/services/minor_profile';

// --- fixtures --------------------------------------------------------------

const BOT = 'usr_bot';
const USER = 'user-me';
const OTHER = 'user-them';

/**
 * `seeker` profiles carry a private `beneficiary_name` (pre-masked in
 * item_state); `provider` profiles declare a public `display_name_field`.
 * `connect` reveals PII only on `accepted`.
 */
const NETWORK_CONFIG = {
  id: 'test_net',
  domains: [
    {
      id: 'provider',
      item_schemas: {
        'profile_1.0': { display_name_field: 'organisation_name' },
      },
    },
    {
      id: 'seeker',
      item_schemas: {
        'profile_1.0': {
          properties: { beneficiary_name: { type: 'string', private: true } },
        },
      },
    },
  ],
  actions: {
    connect: {
      interactions: [
        {
          from_network: 'test_net',
          from_domain: 'seeker',
          from_items: [],
          to_network: 'test_net',
          to_domain: 'provider',
          to_items: [],
          reveals_pii_on_status: ['accepted'],
        },
      ],
    },
  },
};

function actionRow(overrides: Record<string, unknown> = {}) {
  return {
    action_id: 'act-1',
    action_type: 'connect',
    action_status: 'created',
    source_item_id: 'src-1',
    source_item_network: 'test_net',
    source_item_domain: 'seeker',
    source_item_type: 'profile_1.0',
    source_item_owner: USER,
    target_item_id: 'tgt-1',
    target_item_network: 'test_net',
    target_item_domain: 'provider',
    target_item_type: 'profile_1.0',
    target_item_owner: OTHER,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-02T00:00:00Z'),
    ...overrides,
  };
}

/** Private-name (seeker) item: item_state carries the mask already. */
function seekerItem(overrides: Record<string, unknown> = {}) {
  return {
    item_id: 'src-1',
    item_network: 'test_net',
    item_domain: 'seeker',
    item_type: 'profile_1.0',
    item_state: { beneficiary_name: 'M***' },
    item_private_state: 'cipher-src-1',
    lifecycle_status: 'live',
    ...overrides,
  };
}

/** Public-name (provider) item. */
function providerItem(overrides: Record<string, unknown> = {}) {
  return {
    item_id: 'tgt-1',
    item_network: 'test_net',
    item_domain: 'provider',
    item_type: 'profile_1.0',
    item_state: { organisation_name: 'Mobility World India' },
    item_private_state: null,
    lifecycle_status: 'live',
    ...overrides,
  };
}

/** ciphertext → the private fields it decrypts to. Unknown blob = throw. */
const ciphers: Record<string, Record<string, unknown>> = {};

function primeDb(
  count: unknown,
  rows: unknown[],
  itemRows: unknown[] = [],
  opts: { itemOwner?: string | null; itemId?: string; birthYear?: number } = {},
): void {
  // #439 Task 6: an `item_id` query runs an ownership pre-check on `items`
  // BEFORE the count/page/items queries, so its result has to be queued first.
  // `itemOwner: null` = no such row (the not-found → same-403 path).
  if ('itemOwner' in opts) {
    dbState.queue.push(
      opts.itemOwner === null ? [] : [{ item_id: opts.itemId, created_by: opts.itemOwner, subject_birth_year: opts.birthYear ?? null }],
    );
  }
  dbState.queue.push([{ count }], rows, itemRows);
}

/** Applied-filters echo the handler adds to `meta` (#439). Defaults = no filters. */
function appliedMeta(over: Record<string, unknown> = {}) {
  return { sort: 'recent', statuses: [], types: [], facets: [], ...over };
}

// --- harness ---------------------------------------------------------------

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

const log = { error: vi.fn(), warn: vi.fn() };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...a: any[]) => Promise<unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const routes: any[] = [];
let handler: AnyFn;

beforeAll(async () => {
  const fakeFastify = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    route: (opts: any) => {
      routes.push(opts);
      handler = opts.handler as AnyFn;
    },
  };
  await fetch_actions(
    fakeFastify as unknown as Parameters<typeof fetch_actions>[0],
    {} as unknown as Parameters<typeof fetch_actions>[1],
  );
});

const SERVICE_ORG = { org_id: 'org_ns', org_type: 'network_service', service_user_id: BOT };

/** Calls as the bot, for USER, unless told otherwise. */
async function call(
  query: Record<string, unknown>,
  user: { id: string } | null = { id: BOT },
  acting_org: typeof SERVICE_ORG | null = SERVICE_ORG,
): Promise<FakeReply> {
  const reply = makeReply();
  await handler(
    {
      log,
      user: user ?? undefined,
      acting_org: acting_org ?? undefined,
      // `sort` carries a Zod default the handler is called past here, so the
      // harness supplies it exactly as validation would.
      query: { limit: 20, offset: 0, sort: 'recent', acting_as_user_id: USER, ...query },
    },
    reply,
  );
  return reply;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bodyOf = (r: FakeReply) => r.body as any;

const dialect = new PgDialect();
/** One side's parameters: the owner, then the birth year from which a profile is a minor's. */
const heldBy = (userId: string) => [userId, minorBirthYearFloor()];
function renderWhere(i: number) {
  return dialect.sqlToQuery(dbState.calls[i].where as SQL);
}

beforeEach(() => {
  dbState.queue.length = 0;
  dbState.calls.length = 0;
  dbState.failWith = null;
  dbState.failAtCall = null;
  for (const k of Object.keys(ciphers)) delete ciphers[k];
  vi.clearAllMocks();
  findAccountById.mockReset().mockImplementation(async (id: string) => ({ id, age: 30 }));
  minorItemIds.mockReset().mockResolvedValue(new Set());
  isOrgMember.mockReset().mockResolvedValue(true);
  holdsGuardianDomainProfile.mockReset().mockResolvedValue(false);
  getNetworkConfigById.mockResolvedValue(NETWORK_CONFIG);
  decryptItemPrivate.mockImplementation(
    (row: { item_state: Record<string, unknown>; item_private_state: string }) => {
      // Mirrors the real util: no ciphertext → the public state is the merged
      // state; a bad blob throws.
      if (!row.item_private_state) return { mergedState: row.item_state };
      const extra = ciphers[row.item_private_state];
      if (!extra) throw new Error('decrypt failed');
      return { mergedState: { ...row.item_state, ...extra } };
    },
  );
});

// --- tests -----------------------------------------------------------------

describe('fetch_actions route registration', () => {
  it('registers GET /fetch behind auth with the action tag', () => {
    expect(routes).toHaveLength(1);
    expect(routes[0].url).toBe('/fetch');
    expect(routes[0].method).toBe('GET');
    // Auth, then the service-only gate of a rollover call.
    expect(routes[0].preHandler).toHaveLength(2);
    expect(routes[0].config).toEqual({ rbac: { access: 'service' }, voice_allowed: true });
    expect(routes[0].schema.tags).toEqual(['action']);
    expect(routes[0].schema.response[200]).toBeDefined();
  });
});

describe('fetch_actions_handler — auth', () => {
  it('401 UNAUTHORIZED with no authenticated user (no query issued)', async () => {
    const reply = await call({}, null);

    expect(reply.statusCode).toBe(401);
    expect(bodyOf(reply).error).toBe('UNAUTHORIZED');
    expect(dbState.calls).toHaveLength(0);
  });
});

describe('fetch_actions_handler — acting_as_user_id', () => {
  it('400 ACTING_AS_REQUIRED when no person is named (no query issued)', async () => {
    const reply = await call({ acting_as_user_id: undefined });

    expect(reply.statusCode).toBe(400);
    expect(bodyOf(reply).error).toBe('ACTING_AS_REQUIRED');
    expect(findAccountById).not.toHaveBeenCalled();
    expect(dbState.calls).toHaveLength(0);
  });

  it('403 ACTING_ORG_NOT_MEMBER when the service user is not a member of the acting org', async () => {
    isOrgMember.mockResolvedValueOnce(false);

    const reply = await call({ acting_as_user_id: OTHER }, { id: BOT }, SERVICE_ORG);

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).error).toBe('ACTING_ORG_NOT_MEMBER');
    expect(isOrgMember).toHaveBeenCalledWith('usr_bot', 'org_ns');
    expect(findAccountById).not.toHaveBeenCalled();
  });

  it('400 U18_NOT_ALLOWED for a participant with no age on file and a guardian-domain profile', async () => {
    findAccountById.mockResolvedValueOnce({ id: OTHER, age: null });
    holdsGuardianDomainProfile.mockResolvedValueOnce(true);

    const reply = await call({ acting_as_user_id: OTHER }, { id: BOT }, SERVICE_ORG);

    expect(reply.statusCode).toBe(400);
    expect(bodyOf(reply).error).toBe('U18_NOT_ALLOWED');
    expect(holdsGuardianDomainProfile).toHaveBeenCalledWith(OTHER);
    expect(dbState.calls).toHaveLength(0);
  });

  it('400 CANNOT_OVERRIDE_SELF without an acting org (no query issued)', async () => {
    const reply = await call({ acting_as_user_id: OTHER }, { id: BOT }, null);

    expect(reply.statusCode).toBe(400);
    expect(bodyOf(reply).error).toBe('CANNOT_OVERRIDE_SELF');
    expect(dbState.calls).toHaveLength(0);
  });

  it('403 ACTING_ORG_TYPE_NOT_ALLOWED for an aggregator org', async () => {
    const reply = await call({ acting_as_user_id: OTHER }, { id: BOT }, { ...SERVICE_ORG, org_type: 'aggregator' });

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).error).toBe('ACTING_ORG_TYPE_NOT_ALLOWED');
  });

  it('404 USER_NOT_FOUND for an unknown participant', async () => {
    findAccountById.mockResolvedValueOnce(null);

    const reply = await call({ acting_as_user_id: OTHER }, { id: BOT }, SERVICE_ORG);

    expect(reply.statusCode).toBe(404);
    expect(bodyOf(reply).error).toBe('USER_NOT_FOUND');
    expect(dbState.calls).toHaveLength(0);
  });

  it('400 U18_NOT_ALLOWED for a minor participant', async () => {
    findAccountById.mockResolvedValueOnce({ id: OTHER, age: 15 });

    const reply = await call({ acting_as_user_id: OTHER }, { id: BOT }, SERVICE_ORG);

    expect(reply.statusCode).toBe(400);
    expect(bodyOf(reply).error).toBe('U18_NOT_ALLOWED');
    expect(dbState.calls).toHaveLength(0);
  });

  it("scopes the query to the participant, not the calling service user", async () => {
    findAccountById.mockResolvedValueOnce({ id: OTHER, age: 30 });
    primeDb('0', []);

    const reply = await call({ acting_as_user_id: OTHER }, { id: BOT }, SERVICE_ORG);

    expect(reply.statusCode).toBe(200);
    expect(findAccountById).toHaveBeenCalledWith(OTHER);
    expect(renderWhere(0).params).toEqual([...heldBy(OTHER), ...heldBy(OTHER)]);
  });
});

describe('fetch_actions_handler — ownership scoping', () => {
  it('defaults to actions on EITHER side of the caller', async () => {
    primeDb('3', []);

    const reply = await call({});

    expect(reply.statusCode).toBe(200);
    const q = renderWhere(0);
    expect(q.sql).toContain('"source_item_owner"');
    expect(q.sql).toContain('"target_item_owner"');
    expect(q.sql).toContain(' or ');
    expect(q.params).toEqual([...heldBy(USER), ...heldBy(USER)]);
  });

  it('ownership_role=initiated scopes to source_item_owner only', async () => {
    primeDb(1, []);

    await call({ ownership_role: 'initiated' });

    const q = renderWhere(0);
    expect(q.sql).toContain('"source_item_owner"');
    expect(q.sql).not.toContain('"target_item_owner"');
    expect(q.params).toEqual(heldBy(USER));
  });

  it('ownership_role=received scopes to target_item_owner only', async () => {
    primeDb(1, []);

    await call({ ownership_role: 'received' });

    const q = renderWhere(0);
    expect(q.sql).toContain('"target_item_owner"');
    expect(q.sql).not.toContain('"source_item_owner"');
    expect(q.params).toEqual(heldBy(USER));
  });

  it('tags ownership_roles with both sides when the caller owns both items', async () => {
    primeDb(1, [actionRow({ target_item_owner: USER })], [
      seekerItem(),
      providerItem(),
    ]);

    const reply = await call({});

    expect(bodyOf(reply).actions[0].ownership_roles).toEqual([
      'initiated',
      'received',
    ]);
  });

  it('tags only received when the caller owns just the target item', async () => {
    primeDb(1, [actionRow({ source_item_owner: OTHER, target_item_owner: USER })]);

    const reply = await call({});

    expect(bodyOf(reply).actions[0].ownership_roles).toEqual(['received']);
  });
});

describe('fetch_actions_handler — filters', () => {
  it('applies action_id / action_type / action_status filters', async () => {
    primeDb(1, []);

    await call({
      action_id: 'act-1',
      action_type: 'connect',
      action_status: 'accepted',
    });

    const q = renderWhere(0);
    expect(q.sql).toContain('"action_id"');
    expect(q.sql).toContain('"action_type"');
    expect(q.sql).toContain('"action_status"');
    expect(q.params).toEqual(['act-1', 'connect', 'accepted', ...heldBy(USER), ...heldBy(USER)]);
  });

  // The ownership pre-check is query 0 for every `item_id` request (#439), so
  // the action WHERE these assert on is query 1.
  it('item_id alone matches the item on EITHER side of the action', async () => {
    primeDb(1, [], [], { itemOwner: USER, itemId: 'src-1' });

    await call({ item_id: 'src-1' });

    const q = renderWhere(1);
    expect(q.sql).toContain('"source_item_id"');
    expect(q.sql).toContain('"target_item_id"');
    // item_id OR-pair, then the owner OR-pair.
    expect(q.params).toEqual(['src-1', 'src-1', ...heldBy(USER), ...heldBy(USER)]);
  });

  it('item_id + initiated narrows to source_item_id', async () => {
    primeDb(1, [], [], { itemOwner: USER, itemId: 'src-1' });

    await call({ item_id: 'src-1', ownership_role: 'initiated' });

    const q = renderWhere(1);
    expect(q.sql).toContain('"source_item_id"');
    expect(q.sql).not.toContain('"target_item_id"');
    expect(q.params).toEqual(['src-1', ...heldBy(USER)]);
  });

  it('item_id + received narrows to target_item_id', async () => {
    primeDb(1, [], [], { itemOwner: USER, itemId: 'tgt-1' });

    await call({ item_id: 'tgt-1', ownership_role: 'received' });

    const q = renderWhere(1);
    expect(q.sql).toContain('"target_item_id"');
    expect(q.sql).not.toContain('"source_item_id"');
    expect(q.params).toEqual(['tgt-1', ...heldBy(USER)]);
  });

  it('403 FORBIDDEN_ITEM for an item_id the caller does not own, before any action query', async () => {
    primeDb(1, [], [], { itemOwner: OTHER, itemId: 'not-mine' });

    const reply = await call({ item_id: 'not-mine' });

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply).error).toBe('FORBIDDEN_ITEM');
    // Only the ownership probe ran — no count/page query leaked out.
    expect(dbState.calls).toHaveLength(1);
  });

  it('an item_id that does not exist returns the SAME 403 body (no existence leak)', async () => {
    primeDb(1, [], [], { itemOwner: null });

    const reply = await call({ item_id: 'ghost' });

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply)).toEqual({
      error: 'FORBIDDEN_ITEM',
      message: 'item_id is not owned by the caller',
    });
  });

  it("403 FORBIDDEN_ITEM, the same body, for a minor's profile the person holds as guardian", async () => {
    primeDb(1, [], [], { itemOwner: USER, itemId: 'ward-1', birthYear: new Date().getUTCFullYear() - 10 });

    const reply = await call({ item_id: 'ward-1' });

    expect(reply.statusCode).toBe(403);
    expect(bodyOf(reply)).toEqual({
      error: 'FORBIDDEN_ITEM',
      message: 'item_id is not owned by the caller',
    });
    expect(dbState.calls).toHaveLength(1);
  });

  it("leaves out requests on a minor's profile on either side", async () => {
    primeDb(0, []);

    await call({});

    const { sql } = renderWhere(0);
    for (const side of ['source', 'target']) {
      expect(sql).toMatch(
        new RegExp(`"${side}_item_owner" = \\$\\d+ and exists \\(select 1 from "items".*"${side}_item_id".*"subject_birth_year" is null or`),
      );
    }
  });

  it('count and page queries share the same where clause', async () => {
    primeDb(1, [actionRow()], [seekerItem(), providerItem()]);

    await call({ action_status: 'created' });

    expect(dbState.calls[0].where).toBe(dbState.calls[1].where);
  });
});

describe('fetch_actions_handler — pagination & meta', () => {
  it('forwards limit/offset to the page query and echoes them in meta', async () => {
    primeDb('42', []);

    const reply = await call({ limit: 5, offset: 10 });

    expect(dbState.calls[1].limit).toBe(5);
    expect(dbState.calls[1].offset).toBe(10);
    expect(bodyOf(reply).meta).toEqual({
      total: 42,
      limit: 5,
      offset: 10,
      applied: appliedMeta(),
    });
  });

  it('orders by updated_at desc then created_at desc', async () => {
    primeDb(0, []);

    await call({});

    const orderBy = dbState.calls[1].orderBy ?? [];
    expect(orderBy).toHaveLength(2);
    const first = dialect.sqlToQuery(orderBy[0] as SQL).sql;
    const second = dialect.sqlToQuery(orderBy[1] as SQL).sql;
    expect(first).toContain('"updated_at"');
    expect(first).toContain('desc');
    expect(second).toContain('"created_at"');
    expect(second).toContain('desc');
  });

  it('skips the items query entirely on an empty page', async () => {
    primeDb(0, []);

    const reply = await call({});

    expect(bodyOf(reply)).toEqual({
      meta: { total: 0, limit: 20, offset: 0, applied: appliedMeta() },
      actions: [],
    });
    // count + page rows only — resolveItemNames short-circuits.
    expect(dbState.calls).toHaveLength(2);
    expect(getNetworkConfigById).not.toHaveBeenCalled();
  });

  it('coerces string timestamps into Date instances', async () => {
    primeDb(1, [
      actionRow({
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
      }),
    ]);

    const reply = await call({});

    const action = bodyOf(reply).actions[0];
    expect(action.created_at).toBeInstanceOf(Date);
    expect(action.updated_at).toBeInstanceOf(Date);
    expect(action.created_at.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('passes Date timestamps through untouched', async () => {
    const created = new Date('2026-03-03T03:03:03.000Z');
    primeDb(1, [actionRow({ created_at: created })]);

    const reply = await call({});

    expect(bodyOf(reply).actions[0].created_at).toBe(created);
  });
});

describe('fetch_actions_handler — display names & PII gating', () => {
  it('returns a public display_name_field value as-is and never decrypts it', async () => {
    primeDb(1, [actionRow()], [providerItem()]);

    const reply = await call({});

    const action = bodyOf(reply).actions[0];
    expect(action.target_item_name).toBe('Mobility World India');
    // Source item was not in the items result → no name resolvable.
    expect(action.source_item_name).toBeNull();
    expect(decryptItemPrivate).not.toHaveBeenCalled();
  });

  it('keeps a private name masked when the status does not reveal PII', async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    primeDb(1, [actionRow({ action_status: 'created' })], [
      seekerItem(),
      providerItem(),
    ]);

    const reply = await call({});

    expect(bodyOf(reply).actions[0].source_item_name).toBe('M***');
    expect(decryptItemPrivate).not.toHaveBeenCalled();
  });

  it('reveals the real private name on a reveal status when the profile is live', async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: '  Meera Kumari  ' };
    primeDb(1, [actionRow({ action_status: 'accepted' })], [
      seekerItem(),
      providerItem(),
    ]);

    const reply = await call({});

    expect(bodyOf(reply).actions[0].source_item_name).toBe('Meera Kumari');
    expect(decryptItemPrivate).toHaveBeenCalledTimes(1);
  });

  it('keeps the mask on a reveal status when the named profile is not live (#273)', async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    primeDb(1, [actionRow({ action_status: 'accepted' })], [
      seekerItem({ lifecycle_status: 'paused' }),
      providerItem(),
    ]);

    const reply = await call({});

    expect(bodyOf(reply).actions[0].source_item_name).toBe('M***');
    expect(decryptItemPrivate).not.toHaveBeenCalled();
  });

  it('falls back to the mask and warns when decrypt throws', async () => {
    // No entry in `ciphers` → the decrypt mock throws.
    primeDb(1, [actionRow({ action_status: 'accepted' })], [
      seekerItem(),
      providerItem(),
    ]);

    const reply = await call({});

    expect(reply.statusCode).toBe(200);
    expect(bodyOf(reply).actions[0].source_item_name).toBe('M***');
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ item_id: 'src-1', field: 'beneficiary_name' }),
      expect.stringContaining('pii decrypt failed'),
    );
  });

  it('falls back to the mask when the row carries no ciphertext', async () => {
    primeDb(1, [actionRow({ action_status: 'accepted' })], [
      seekerItem({ item_private_state: null }),
      providerItem(),
    ]);

    const reply = await call({});

    // encrypted:'' → decrypt returns the public state, whose value is the mask.
    expect(bodyOf(reply).actions[0].source_item_name).toBe('M***');
  });

  it('picks the first populated conventional private-name field', async () => {
    ciphers['cipher-src-1'] = { full_name: 'Real Person' };
    primeDb(1, [actionRow({ action_status: 'accepted' })], [
      seekerItem({ item_state: { beneficiary_name: '   ', full_name: 'R***' } }),
    ]);

    const reply = await call({});

    expect(bodyOf(reply).actions[0].source_item_name).toBe('Real Person');
    expect(decryptItemPrivate).toHaveBeenCalledWith(
      expect.objectContaining({ item_private_state: 'cipher-src-1' }),
    );
  });

  it("keeps a minor's private name masked after acceptance, never decrypts it, and still shows a public name", async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    minorItemIds.mockResolvedValue(new Set(['src-1', 'tgt-1']));
    primeDb(1, [actionRow({ action_status: 'accepted' })], [seekerItem(), providerItem()]);

    const reply = await call({});

    expect(minorItemIds).toHaveBeenCalledTimes(1);
    expect(minorItemIds).toHaveBeenCalledWith(['src-1', 'tgt-1']);
    expect(bodyOf(reply).actions[0].source_item_name).toBe('M***');
    expect(bodyOf(reply).actions[0].target_item_name).toBe('Mobility World India');
    expect(decryptItemPrivate).not.toHaveBeenCalled();
  });

  it('returns null (not the item_id) when no name field resolves at all', async () => {
    primeDb(1, [actionRow()], [
      seekerItem({ item_state: { unrelated: 'x' } }),
      providerItem({ item_state: {} }),
    ]);

    const reply = await call({});

    const action = bodyOf(reply).actions[0];
    expect(action.source_item_name).toBeNull();
    expect(action.target_item_name).toBeNull();
  });

  it('masks and warns when the reveal-status lookup throws (unknown action type)', async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    primeDb(
      1,
      [actionRow({ action_type: 'not_in_config', action_status: 'accepted' })],
      [seekerItem(), providerItem()],
    );

    const reply = await call({});

    expect(reply.statusCode).toBe(200);
    expect(bodyOf(reply).actions[0].source_item_name).toBe('M***');
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ action_id: 'act-1', action_type: 'not_in_config' }),
      expect.stringContaining('pii reveal-status resolution failed'),
    );
  });

  it('masks (fail-closed) when the network config cannot be loaded', async () => {
    getNetworkConfigById.mockRejectedValue(new Error('config down'));
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    primeDb(1, [actionRow({ action_status: 'accepted' })], [
      seekerItem(),
      providerItem(),
    ]);

    const reply = await call({});

    expect(reply.statusCode).toBe(200);
    // No schema → no public display name; the pre-masked state value is used.
    expect(bodyOf(reply).actions[0].source_item_name).toBe('M***');
    expect(bodyOf(reply).actions[0].target_item_name).toBeNull();
  });

  it('memoises the network config per pass and the decrypt per item', async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    // Same seeker item is the source of one action and the target of another.
    primeDb(
      2,
      [
        actionRow({ action_id: 'act-1', action_status: 'accepted' }),
        actionRow({
          action_id: 'act-2',
          action_status: 'accepted',
          source_item_id: 'tgt-1',
          source_item_domain: 'provider',
          target_item_id: 'src-1',
          target_item_domain: 'seeker',
          target_item_network: 'test_net',
        }),
      ],
      [seekerItem(), providerItem()],
    );

    const reply = await call({});

    // One decrypt for src-1 despite it appearing on both rows.
    expect(decryptItemPrivate).toHaveBeenCalledTimes(1);
    // Two independent caches (resolveItemNames + the reveal-status pass), each
    // hitting the single network exactly once.
    expect(getNetworkConfigById).toHaveBeenCalledTimes(2);
    expect(bodyOf(reply).actions[0].source_item_name).toBe('Meera Kumari');
    // act-2's interaction (provider → seeker) is not declared, so it masks.
    expect(bodyOf(reply).actions[1].target_item_name).toBe('M***');
  });
});

describe('fetch_actions_handler — failures', () => {
  it('500 INTERNAL_SERVER_ERROR when the count query fails', async () => {
    dbState.failWith = new Error('db down');

    const reply = await call({});

    expect(reply.statusCode).toBe(500);
    expect(bodyOf(reply).error).toBe('INTERNAL_SERVER_ERROR');
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Failed to fetch actions',
    );
  });

  it('logs a failure without the search text, which can be a name', async () => {
    dbState.failWith = new Error('db down');

    await call({ q: 'Meera Kumari' });

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('Meera');
  });

  it('500 when the item-name lookup fails', async () => {
    primeDb(1, [actionRow()]);
    dbState.failWith = new Error('items query down');
    dbState.failAtCall = 3;

    const reply = await call({});

    expect(reply.statusCode).toBe(500);
    expect(bodyOf(reply).error).toBe('INTERNAL_SERVER_ERROR');
  });

  it('500 when the count row is missing', async () => {
    dbState.queue.push([], []);

    const reply = await call({});

    expect(reply.statusCode).toBe(500);
    expect(bodyOf(reply).error).toBe('INTERNAL_SERVER_ERROR');
  });
});

// --- My Actions revamp: search, counterparty column fields ------------------------
// The caller owns the provider (target); the counterparty is the seeker, whose
// name is private. Search/column-field rows go through the enriched path: rows
// query, then items query (no count query).
describe('fetch_actions_handler — search on unmasked names only', () => {
  const received = (status: string) =>
    actionRow({ action_status: status, source_item_owner: OTHER, target_item_owner: USER });

  it('matches a private counterparty name once it is revealed', async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    dbState.queue.push([received('accepted')], [seekerItem(), providerItem()]);

    const reply = await call({ q: 'meera' });

    expect(reply.statusCode).toBe(200);
    expect(bodyOf(reply).meta.total).toBe(1);
  });

  it("never matches a minor's private name, even at a reveal status", async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    minorItemIds.mockResolvedValue(new Set(['src-1']));
    dbState.queue.push([received('accepted')], [seekerItem(), providerItem()]);

    const reply = await call({ q: 'meera' });

    expect(reply.statusCode).toBe(200);
    expect(bodyOf(reply).meta.total).toBe(0);
    expect(decryptItemPrivate).not.toHaveBeenCalled();
  });

  it('never matches a name that is still masked — not even by its mask', async () => {
    ciphers['cipher-src-1'] = { beneficiary_name: 'Meera Kumari' };
    dbState.queue.push([received('created')], [seekerItem(), providerItem()]);

    const reply = await call({ q: 'm' });

    // "Mobility World India" is the caller's own public name, so search the
    // seeker's real first letters instead of a shared prefix.
    expect(bodyOf(reply).meta.total).toBe(1);
    const miss = await (async () => {
      dbState.queue.push([received('created')], [seekerItem(), providerItem()]);
      return call({ q: 'meera' });
    })();
    expect(bodyOf(miss).meta.total).toBe(0);
    expect(decryptItemPrivate).not.toHaveBeenCalled();
  });
});

describe('fetch_actions_handler — include=column_fields', () => {
  it('returns only the interaction column fields the schema declares non-private', async () => {
    getNetworkConfigById.mockResolvedValue({
      ...NETWORK_CONFIG,
      domains: [
        NETWORK_CONFIG.domains[0],
        {
          id: 'seeker',
          item_schemas: {
            'profile_1.0': {
              properties: {
                beneficiary_name: { type: 'string', private: true },
                gender: { type: 'string' },
              },
            },
          },
        },
      ],
      actions: {
        connect: {
          interactions: [
            {
              ...NETWORK_CONFIG.actions.connect.interactions[0],
              column_fields: { from: ['gender', 'beneficiary_name', 'undeclared'], to: [] },
            },
          ],
        },
      },
    });
    primeDb(
      1,
      [actionRow({ source_item_owner: OTHER, target_item_owner: USER })],
      [seekerItem({ item_state: { beneficiary_name: 'M***', gender: 'Female' } }), providerItem()],
    );

    const reply = await call({ include: ['column_fields'] });

    expect(bodyOf(reply).actions[0].counterparty).toEqual({
      network: 'test_net',
      domain: 'seeker',
      item_type: 'profile_1.0',
      column_fields: { gender: 'Female' },
    });
  });

  it('omits counterparty unless asked for', async () => {
    primeDb(1, [actionRow()], [seekerItem(), providerItem()]);
    const reply = await call({});
    expect(bodyOf(reply).actions[0]).not.toHaveProperty('counterparty');
  });
});

describe('fetch_actions_handler — include=counts', () => {
  it('adds the saved-view counts to meta, scoped by profile and action type', async () => {
    primeDb(1, [actionRow()], [seekerItem(), providerItem()]);
    const reply = await call({ include: ['counts'], action_type: ['connect'] });
    expect(bodyOf(reply).meta.counts).toEqual({ all: 5, needs_response: 2, ready_to_export: 1, sent: 3 });
    // The same scope as the list, so a hidden request is not counted either.
    const [scope] = countScopedActionsForViews.mock.calls[0] as unknown as [{ source: SQL; target: SQL }];
    expect(dialect.sqlToQuery(scope.source).params).toEqual(heldBy(USER));
    expect(dialect.sqlToQuery(scope.source).sql).toContain('"subject_birth_year"');
    expect(dialect.sqlToQuery(scope.target).params).toEqual(heldBy(USER));
    expect(countScopedActionsForViews).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action_type: ['connect'], item_ids: [] }),
    );
  });

  it('leaves counts out unless asked for', async () => {
    primeDb(1, [actionRow()], [seekerItem(), providerItem()]);
    const reply = await call({});
    expect(bodyOf(reply).meta).not.toHaveProperty('counts');
    expect(countScopedActionsForViews).not.toHaveBeenCalled();
  });
});
