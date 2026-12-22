import { describe, it, expect, vi, beforeEach } from 'vitest';

// --- mocks (hoisted) -------------------------------------------------------
// Unit tests for the three thin item route handlers (update / fetch / delete).
// Everything they touch is mocked: the real coverage of these files otherwise
// only comes from *.integration.test.ts, which the default run excludes.
//
// `fetch_items_handler` is NOT exported, so that one is reached by registering
// the plugin against a fake fastify and pulling the captured route back out.
const {
  dbState,
  deletes,
  updateItemInternal,
  ItemServiceError,
  DrizzleQueryError,
  DatabaseError,
  publishItemEvent,
  invalidateItemFetchCache,
  decryptItemPrivate,
  isServedDomainBinding,
  replyForUnservedDomain,
  getCachedLocalItemFetch,
  fetchLocalItems,
  auth_middleware_if_enabled,
} = vi.hoisted(() => {
  class ItemServiceError extends Error {
    statusCode: number;
    errorCode: string;
    details?: Record<string, unknown>;
    constructor(
      statusCode: number,
      errorCode: string,
      message: string,
      details?: Record<string, unknown>,
    ) {
      super(message);
      this.statusCode = statusCode;
      this.errorCode = errorCode;
      this.details = details;
    }
  }
  class DatabaseError extends Error {
    code: string;
    constructor(code: string) {
      super(`pg error ${code}`);
      this.code = code;
    }
  }
  class DrizzleQueryError extends Error {
    constructor(message: string, cause?: unknown) {
      super(message);
      (this as { cause?: unknown }).cause = cause;
    }
  }

  return {
    // Resettable state — never monkey-patch a shared queue, an override there
    // leaks into every later test in the file.
    dbState: {
      failWith: null as Error | null,
      deleteRows: [] as Record<string, unknown>[],
    },
    deletes: [] as { table: unknown; where: unknown; cols: unknown }[],
    ItemServiceError,
    DrizzleQueryError,
    DatabaseError,
    // Params are declared on every vi.fn: `vi.fn(() => ...)` infers a zero-arg
    // signature and then `mock.calls[0][0]` fails tsc.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    updateItemInternal: vi.fn(async (..._a: any[]) => ({ row: {} })),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    publishItemEvent: vi.fn(async (..._a: any[]) => {}),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    invalidateItemFetchCache: vi.fn(async (..._a: any[]) => {}),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    decryptItemPrivate: vi.fn((..._a: any[]) => ({ mergedState: {} })),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    isServedDomainBinding: vi.fn((..._a: any[]) => true),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    replyForUnservedDomain: vi.fn(async (..._a: any[]): Promise<unknown> => undefined),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getCachedLocalItemFetch: vi.fn(async (..._a: any[]): Promise<unknown> => undefined),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fetchLocalItems: vi.fn(async (..._a: any[]): Promise<unknown> => undefined),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    auth_middleware_if_enabled: vi.fn(async (..._a: any[]) => {}),
  };
});

const { dispatchItemLifecycleNotification, invalidateActiveVerification } = vi.hoisted(() => ({
  dispatchItemLifecycleNotification: vi.fn(async (..._a: unknown[]) => {}),
  invalidateActiveVerification: vi.fn(async (..._a: unknown[]) => {}),
}));
// update_item lazy-imports this; the mock intercepts the dynamic import.
vi.mock('@/services/verification/edit_check', () => ({
  applyVerificationEditCheck: vi.fn(async () => 'none'),
  invalidateActiveVerification: (...a: unknown[]) => invalidateActiveVerification(...a),
}));
vi.mock('@/services/verification/records', () => ({
  loadVerificationRows: vi.fn(async () => new Map()),
  buildVerificationBlock: vi.fn(async () => null),
  settingsFor: vi.fn(async () => null),
  itemSchemaProperties: vi.fn(async () => ({})),
}));
vi.mock('@/feature_configs', () => ({
  getFeatureConfig: vi.fn(async () => null),
  getVerificationSettings: vi.fn(async () => null),
}));

vi.mock('@/notifications/notify_item_lifecycle', () => ({
  dispatchItemLifecycleNotification: (...a: unknown[]) => dispatchItemLifecycleNotification(...a),
}));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const tx = {
    // delete_item reads the caller-owned row first; owned iff it would delete it.
    select: () => ({
      from: () => ({
        where: () => ({ for: () => Promise.resolve(dbState.deleteRows.map((r) => ({ item_id: r.item_id }))) }),
      }),
    }),
    delete: (table: unknown) => ({
      where: (where: unknown) => ({
        returning: (cols: unknown) => {
          if (dbState.failWith) return Promise.reject(dbState.failWith);
          deletes.push({ table, where, cols });
          return Promise.resolve(dbState.deleteRows);
        },
      }),
    }),
  };
  return { db: { ...tx, transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } };
});

vi.mock('@dpg/database', () => ({
  DatabaseError,
  items: {
    item_id: 'items.item_id',
    created_by: 'items.created_by',
    item_network: 'items.item_network',
    item_domain: 'items.item_domain',
    item_type: 'items.item_type',
  },
}));

vi.mock('drizzle-orm', () => ({
  DrizzleQueryError,
  eq: (col: unknown, val: unknown) => ({ op: 'eq', col, val }),
  and: (...parts: unknown[]) => ({ op: 'and', parts }),
}));

const { removeProfileContacts } = vi.hoisted(() => ({
  removeProfileContacts: vi.fn(async (..._a: unknown[]) => ({ removed: 0, orphansDeleted: 0 })),
}));
vi.mock('@/services/items/profile_contacts', () => ({
  syncProfileContacts: async () => ({ added: 0, removed: 0, orphansDeleted: 0, skipped: 0 }),
  removeProfileContacts: (...a: unknown[]) => removeProfileContacts(...a),
}));

vi.mock('@dpg/schemas', async () => {
  const { hiddenFields } = await vi.importActual<{ hiddenFields: typeof import('@dpg/schemas').hiddenFields }>('@dpg/schemas/show_if');
  const leaf: Record<string, unknown> = {};
  leaf.array = () => leaf;
  leaf.optional = () => leaf;
  leaf.extend = () => leaf;
  return {
    default: {
      object: (shape: unknown) => ({ shape, optional: () => leaf }),
      number: () => leaf,
      boolean: () => leaf,
      null: () => leaf,
      string: () => leaf,
      enum: () => leaf,
      array: () => leaf,
    },
    ItemResponseSchema: leaf,
    UpdateItemBodySchema: { kind: 'update-body' },
    UpdateItemParamsSchema: { kind: 'item-params' },
    FetchItemsQuerySchema: { kind: 'fetch-query' },
    compareCodeUnits: (a: string, b: string) => (a < b ? -1 : Number(a > b)),
    hiddenFields,
  };
});

vi.mock('@api/plugins/auth/auth_middleware', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  auth_middleware_if_enabled: (...a: any[]) => auth_middleware_if_enabled(...a),
}));

vi.mock('@/services/item_service', () => ({
  liveLimitMessage: (r: { blockedByLiveLimit?: boolean }) =>
    r.blockedByLiveLimit ? { message: 'LIVE_LIMIT_DRAFT' } : {},
  ItemServiceError,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  updateItemInternal: (...a: any[]) => updateItemInternal(...a),
}));

vi.mock('@/utils/publish_item_event', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  publishItemEvent: (...a: any[]) => publishItemEvent(...a),
}));

vi.mock('@/utils/item_fetch_cache_invalidate', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invalidateItemFetchCache: (...a: any[]) => invalidateItemFetchCache(...a),
}));

vi.mock('@/utils/item_decrypt', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  decryptItemPrivate: (...a: any[]) => decryptItemPrivate(...a),
}));

vi.mock('@/utils/served_domain_guard', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  isServedDomainBinding: (...a: any[]) => isServedDomainBinding(...a),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  replyForUnservedDomain: (...a: any[]) => replyForUnservedDomain(...a),
}));

vi.mock('@/utils/item_fetch_cache', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getCachedLocalItemFetch: (...a: any[]) => getCachedLocalItemFetch(...a),
}));

vi.mock('@/utils/item_fetch_runtime', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchLocalItems: (...a: any[]) => fetchLocalItems(...a),
}));

import { update_item, update_item_handler } from '../update_item';
import { delete_item, delete_item_handler } from '../delete_item';
import { fetch_item, fetch_items } from '../fetch_item';

// --- fakes -----------------------------------------------------------------

interface FakeReply {
  statusCode: number;
  body: unknown;
  code(c: number): FakeReply;
  send(b?: unknown): FakeReply;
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
  const args = [fakeFastify as any, {} as any] as const;
  // Callback-style plugin: it registers synchronously and signals with `done`.
  update_item(...args, () => undefined);
  await delete_item(...args);
  await fetch_items(...args);
}

function routeFor(method: string): FakeRoute {
  const found = routes.find((r) => r.method === method);
  if (!found) throw new Error(`no ${method} item route registered`);
  return found;
}

const log = { error: vi.fn(), warn: vi.fn() };

function baseUpdatedRow(overrides: Record<string, unknown> = {}) {
  return {
    item_id: 'item-1',
    item_network: 'yellow_dot',
    item_domain: 'student',
    item_type: 'profile_1.0',
    item_state: { name: 'Ada' },
    item_private_state: 'cipher-blob',
    created_by: 'user-1',
    ...overrides,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHandler = (req: any, reply: any) => Promise<unknown>;

function callHandler(handler: AnyHandler, req: Record<string, unknown>) {
  const reply = makeReply();
  return handler({ log, ...req }, reply).then(() => reply);
}

beforeEach(async () => {
  dbState.failWith = null;
  dbState.deleteRows = [];
  deletes.length = 0;
  vi.clearAllMocks();
  // Deterministic defaults, re-applied every test (clearAllMocks keeps
  // implementations, but a per-test override must not survive).
  updateItemInternal.mockImplementation(async () => ({ row: baseUpdatedRow(), changed: true }));
  publishItemEvent.mockImplementation(async () => {});
  invalidateItemFetchCache.mockImplementation(async () => {});
  decryptItemPrivate.mockImplementation((row: Record<string, unknown>) => ({
    mergedState: row.item_state as Record<string, unknown>,
  }));
  isServedDomainBinding.mockImplementation(() => true);
  replyForUnservedDomain.mockImplementation(
    async (reply: FakeReply, network: string, domain: string) =>
      reply.code(403).send({
        error: 'UNSERVED_DOMAIN_BINDING',
        message: `This API instance does not serve "${network}/${domain}".`,
      }),
  );
  getCachedLocalItemFetch.mockImplementation(
    async (_filters: unknown, loader: () => Promise<unknown>) => loader(),
  );
  fetchLocalItems.mockImplementation(async () => ({
    meta: { total: 0, limit: 10, offset: 0 },
    items: [],
  }));
  await loadRoutes();
});

// --- plugin registration ---------------------------------------------------

describe('item route registration', () => {
  it('registers PATCH /:itemId, DELETE /:itemId and GET /fetch, each behind auth', () => {
    expect(routes.map((r) => `${r.method} ${r.url}`)).toEqual([
      'PATCH /:itemId',
      'DELETE /:itemId',
      'GET /fetch',
    ]);
    for (const route of routes) {
      // item_routes.ts has no group-level auth hook, so a missing per-route
      // preHandler would leave the endpoint unauthenticated.
      expect(typeof route.preHandler).toBe('function');
      expect(route.schema?.tags).toEqual(['item']);
    }
  });

  it('wires the shared auth middleware as the preHandler', async () => {
    await routeFor('PATCH').preHandler?.({}, {});
    await routeFor('DELETE').preHandler?.({}, {});
    await routeFor('GET').preHandler?.({}, {});
    expect(auth_middleware_if_enabled).toHaveBeenCalledTimes(3);
  });

  it('declares a 204-null response for DELETE and a body schema only on PATCH', () => {
    expect(routeFor('DELETE').schema?.response).toBeDefined();
    expect(routeFor('PATCH').schema?.body).toEqual({ kind: 'update-body' });
    expect(routeFor('DELETE').schema?.body).toBeUndefined();
    expect(routeFor('GET').schema?.query).toEqual({ kind: 'fetch-query' });
  });

  it('exports fetch_item as an alias of the fetch_items plugin', () => {
    expect(fetch_item).toBe(fetch_items);
  });
});

// --- update_item -----------------------------------------------------------

describe('update_item_handler', () => {
  const params = { itemId: 'item-1' };
  const body = { item_state: { name: 'Ada' }, item_locations: [{ lat: 1, lon: 2 }] };

  it('returns 401 when there is no authenticated user', async () => {
    const reply = await callHandler(update_item_handler, { params, body });
    expect(reply.statusCode).toBe(401);
    expect((reply.body as { error: string }).error).toBe('UNAUTHORIZED');
    expect(updateItemInternal).not.toHaveBeenCalled();
  });

  it('updates as a non-admin owner, publishes an upsert event and sweeps the cache', async () => {
    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1', role: 'user' },
    });

    expect(reply.statusCode).toBe(200);
    const [, itemId, callerId, isAdmin, patch] = updateItemInternal.mock.calls[0];
    expect(itemId).toBe('item-1');
    expect(callerId).toBe('user-1');
    expect(isAdmin).toBe(false);
    expect(patch).toEqual({
      item_state: body.item_state,
      item_locations: body.item_locations,
    });

    expect(publishItemEvent.mock.calls[0][0]).toEqual({
      item_network: 'yellow_dot',
      item_domain: 'student',
      item_type: 'profile_1.0',
      item_id: 'item-1',
      op: 'upsert',
    });
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('yellow_dot', 'student');
  });

  it('returns the live-limit message when held', async () => {
    updateItemInternal.mockImplementation(async () => ({
      row: baseUpdatedRow(),
      blockedByLiveLimit: true,
    }));

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1', role: 'user' },
    });

    expect(reply.statusCode).toBe(200);
    expect((reply.body as { message?: string }).message).toBe('LIVE_LIMIT_DRAFT');
  });

  it('sends the owner the update email when something changed', async () => {
    await callHandler(update_item_handler, { params, body, user: { id: 'user-1', role: 'user' } });

    await vi.waitFor(() => expect(dispatchItemLifecycleNotification).toHaveBeenCalledTimes(1));
    expect(dispatchItemLifecycleNotification.mock.calls[0][0]).toMatchObject({ op: 'update' });
  });

  it('sends no email/SMS for a no-op save (e.g. re-saving a parked draft)', async () => {
    updateItemInternal.mockImplementation(async () => ({ row: baseUpdatedRow(), changed: false }));

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1', role: 'user' },
    });

    expect(reply.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 0));
    expect(dispatchItemLifecycleNotification).not.toHaveBeenCalled();
  });

  it('omits message when the update was not blocked by the live limit', async () => {
    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1', role: 'user' },
    });

    expect(reply.body).not.toHaveProperty('message');
  });

  it('passes isAdmin=true through for an admin caller', async () => {
    await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'admin-1', role: 'admin' },
    });
    expect(updateItemInternal.mock.calls[0][3]).toBe(true);
  });

  it('drops item_private_state and returns the decrypted merged state', async () => {
    updateItemInternal.mockImplementation(async () => ({ row: baseUpdatedRow(), changed: true }));
    decryptItemPrivate.mockImplementation(() => ({
      mergedState: { name: 'Ada', phone: '+15550000' },
    }));

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1' },
    });

    const item = (reply.body as { item: Record<string, unknown> }).item;
    expect(item.item_private_state).toBeUndefined();
    expect(item.item_state).toEqual({ name: 'Ada', phone: '+15550000' });
    expect(decryptItemPrivate.mock.calls[0][0]).toEqual({
      item_state: { name: 'Ada' },
      item_private_state: 'cipher-blob',
    });
  });

  it('still returns 200 when cache invalidation fails, logging a warning', async () => {
    invalidateItemFetchCache.mockImplementation(async () => {
      throw new Error('redis down');
    });

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1' },
    });

    expect(reply.statusCode).toBe(200);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('maps an ItemServiceError onto its own status and error code', async () => {
    updateItemInternal.mockImplementation(async () => {
      throw new ItemServiceError(403, 'ITEM_FORBIDDEN', 'not your item');
    });

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-2' },
    });

    expect(reply.statusCode).toBe(403);
    expect(reply.body).toEqual({
      error: 'ITEM_FORBIDDEN',
      message: 'not your item',
    });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("passes an ItemServiceError's details through, e.g. INVALID_ITEM_STATE's per-field map", async () => {
    updateItemInternal.mockImplementation(async () => {
      throw new ItemServiceError(
        400,
        'INVALID_ITEM_STATE',
        'Invalid item_state: ncsJobId: is not an allowed field',
        { fields: { ncsJobId: 'is not an allowed field' } },
      );
    });

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-2' },
    });

    expect(reply.statusCode).toBe(400);
    expect(reply.body).toEqual({
      error: 'INVALID_ITEM_STATE',
      message: 'Invalid item_state: ncsJobId: is not an allowed field',
      fields: { ncsJobId: 'is not an allowed field' },
    });
  });

  it('maps a PG 22P02 (invalid text representation) to 400 INVALID_INPUT', async () => {
    updateItemInternal.mockImplementation(async () => {
      throw new DrizzleQueryError('query failed', new DatabaseError('22P02'));
    });

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1' },
    });

    expect(reply.statusCode).toBe(400);
    expect(reply.body).toEqual({
      error: 'INVALID_INPUT',
      message: 'Invalid value provided',
    });
  });

  it('falls through to 500 for other PG codes (23505 / 23503 are not mapped here)', async () => {
    for (const code of ['23505', '23503']) {
      vi.clearAllMocks();
      updateItemInternal.mockImplementation(async () => {
        throw new DrizzleQueryError('query failed', new DatabaseError(code));
      });

      const reply = await callHandler(update_item_handler, {
        params,
        body,
        user: { id: 'user-1' },
      });

      expect(reply.statusCode).toBe(500);
      expect((reply.body as { error: string }).error).toBe('INTERNAL_SERVER_ERROR');
      expect(log.error).toHaveBeenCalledTimes(1);
    }
  });

  it('falls through to 500 for a DrizzleQueryError with a non-DatabaseError cause', async () => {
    updateItemInternal.mockImplementation(async () => {
      throw new DrizzleQueryError('query failed', new Error('socket closed'));
    });

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1' },
    });

    expect(reply.statusCode).toBe(500);
    expect((reply.body as { error: string }).error).toBe('INTERNAL_SERVER_ERROR');
  });

  it('returns 500 when the item-event publish fails (it is inside the try, uncaught)', async () => {
    publishItemEvent.mockImplementation(async () => {
      throw new Error('redis publish failed');
    });

    const reply = await callHandler(update_item_handler, {
      params,
      body,
      user: { id: 'user-1' },
    });

    expect(reply.statusCode).toBe(500);
    expect((reply.body as { error: string }).error).toBe('INTERNAL_SERVER_ERROR');
    expect(invalidateItemFetchCache).not.toHaveBeenCalled();
  });
});

// --- delete_item -----------------------------------------------------------

describe('delete_item_handler', () => {
  const params = { itemId: 'item-1' };
  const deletedRow = {
    item_id: 'item-1',
    item_network: 'yellow_dot',
    item_domain: 'student',
    item_type: 'profile_1.0',
  };

  it('returns 401 when there is no authenticated user', async () => {
    const reply = await callHandler(delete_item_handler, { params });
    expect(reply.statusCode).toBe(401);
    expect((reply.body as { error: string }).error).toBe('UNAUTHORIZED');
    expect(deletes).toHaveLength(0);
  });

  it('returns 204 with no body, publishes a delete event and sweeps the cache', async () => {
    dbState.deleteRows = [deletedRow];

    const reply = await callHandler(delete_item_handler, {
      params,
      user: { id: 'user-1' },
    });

    expect(reply.statusCode).toBe(204);
    expect(reply.body).toBeUndefined();
    expect(publishItemEvent.mock.calls[0][0]).toEqual({ ...deletedRow, op: 'delete' });
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('yellow_dot', 'student');
    expect(invalidateActiveVerification).toHaveBeenCalledWith(expect.anything(), 'item-1', 'deleted', 'account:user-1');
    expect(removeProfileContacts).toHaveBeenCalledWith(expect.anything(), 'item-1');
  });

  it('scopes the delete to the caller-owned row (no admin bypass)', async () => {
    dbState.deleteRows = [deletedRow];

    await callHandler(delete_item_handler, {
      params,
      user: { id: 'admin-1', role: 'admin' },
    });

    expect(deletes[0].where).toEqual({
      op: 'and',
      parts: [
        { op: 'eq', col: 'items.item_id', val: 'item-1' },
        { op: 'eq', col: 'items.created_by', val: 'admin-1' },
      ],
    });
  });

  it('returns 404 with a non-leaking envelope when nothing was deleted', async () => {
    dbState.deleteRows = [];

    const reply = await callHandler(delete_item_handler, {
      params,
      user: { id: 'user-2' },
    });

    expect(reply.statusCode).toBe(404);
    expect(reply.body).toEqual({
      error: 'ITEM_NOT_FOUND_OR_FORBIDDEN',
      message: 'Item not found or does not belong to the authenticated user',
    });
    expect(publishItemEvent).not.toHaveBeenCalled();
    expect(invalidateItemFetchCache).not.toHaveBeenCalled();
    expect(invalidateActiveVerification).not.toHaveBeenCalled();
    expect(removeProfileContacts).not.toHaveBeenCalled();
  });

  it('still returns 204 when cache invalidation fails, logging a warning', async () => {
    dbState.deleteRows = [deletedRow];
    invalidateItemFetchCache.mockImplementation(async () => {
      throw new Error('redis down');
    });

    const reply = await callHandler(delete_item_handler, {
      params,
      user: { id: 'user-1' },
    });

    expect(reply.statusCode).toBe(204);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('returns 500 and logs when the delete query rejects', async () => {
    dbState.failWith = new Error('connection terminated');

    const reply = await callHandler(delete_item_handler, {
      params,
      user: { id: 'user-1' },
    });

    expect(reply.statusCode).toBe(500);
    expect(reply.body).toEqual({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to delete item',
    });
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('does not special-case a PG 23503 FK violation — it becomes a 500', async () => {
    dbState.failWith = new DrizzleQueryError(
      'delete failed',
      new DatabaseError('23503'),
    );

    const reply = await callHandler(delete_item_handler, {
      params,
      user: { id: 'user-1' },
    });

    expect(reply.statusCode).toBe(500);
    expect((reply.body as { error: string }).error).toBe('INTERNAL_SERVER_ERROR');
  });
});

// --- fetch_items -----------------------------------------------------------

describe('fetch_items_handler', () => {
  const query = {
    item_network: 'yellow_dot',
    item_domain: 'student',
    item_type: 'profile_1.0',
    limit: 10,
    offset: 0,
  };

  function callFetch(req: Record<string, unknown>) {
    return callHandler(routeFor('GET').handler as AnyHandler, req);
  }

  it('returns 401 when there is no authenticated user', async () => {
    const reply = await callFetch({ query });
    expect(reply.statusCode).toBe(401);
    expect((reply.body as { error: string }).error).toBe('UNAUTHORIZED');
    expect(isServedDomainBinding).not.toHaveBeenCalled();
  });

  it('returns 403 UNSERVED_DOMAIN_BINDING for a binding this instance does not serve', async () => {
    isServedDomainBinding.mockImplementation(() => false);

    const reply = await callFetch({ query, user: { id: 'user-1' } });

    expect(reply.statusCode).toBe(403);
    expect((reply.body as { error: string }).error).toBe('UNSERVED_DOMAIN_BINDING');
    expect(isServedDomainBinding).toHaveBeenCalledWith('yellow_dot', 'student');
    expect(replyForUnservedDomain.mock.calls[0].slice(1)).toEqual([
      'yellow_dot',
      'student',
    ]);
    expect(getCachedLocalItemFetch).not.toHaveBeenCalled();
  });

  it('scopes the read to the caller, requests private state and excludes retired items', async () => {
    const reply = await callFetch({ query, user: { id: 'user-1' } });

    expect(reply.statusCode).toBe(200);
    const filters = getCachedLocalItemFetch.mock.calls[0][0] as Record<string, unknown>;
    expect(filters.created_by).toBe('user-1');
    expect(filters.includePrivateState).toBe(true);
    expect(filters.exclude_retired).toBe(true);
    expect(filters.item_network).toBe('yellow_dot');
    expect(filters.limit).toBe(10);
    // The loader closure is what actually hits the DB path.
    expect(fetchLocalItems).toHaveBeenCalledWith(filters);
  });

  it('adds the owner view of verification: not applicable, pending, or verified with unchanged filled fields', async () => {
    const { getVerificationSettings } = await import('@/feature_configs');
    const { loadVerificationRows } = await import('@/services/verification/records');
    const settings = { enabled: true, level: 'verification', bulk_upload_confirmation: 'mandatory', fields: { required: ['name'], optional: ['email', 'trade'] } };
    vi.mocked(getVerificationSettings).mockImplementation(async (_n: string, domain: string) => (domain === 'student' ? settings : null) as never);
    vi.mocked(loadVerificationRows).mockResolvedValueOnce(
      new Map([['v', { active: { attributes: { trade: {}, name: {}, email: {} }, fieldsToCheckAgain: ['email'] } }]]) as never,
    );
    fetchLocalItems.mockImplementation(async () => ({
      meta: { total: 3, limit: 10, offset: 0 },
      items: [
        { item_id: 'v', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', item_network: 'yellow_dot', item_domain: 'student', item_type: 'profile_1.0', item_state: { name: 'A', email: 'a@x.in', trade: 'Welding' } },
        { item_id: 'p', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', item_network: 'yellow_dot', item_domain: 'student', item_type: 'profile_1.0', item_state: { name: 'B' } },
        { item_id: 'n', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', item_network: 'yellow_dot', item_domain: 'mentor', item_type: 'profile_1.0', item_state: {} },
      ],
    }));

    const reply = await callFetch({ query, user: { id: 'user-1' } });

    expect(reply.statusCode).toBe(200);
    const byId = Object.fromEntries(
      (reply.body as { items: Array<{ item_id: string; verification: unknown }> }).items.map((i) => [i.item_id, i.verification]),
    );
    expect(byId.v).toEqual({ status: 'verified', verified_fields: ['name', 'trade'] });
    expect(byId.p).toEqual({ status: 'pending', verified_fields: [] });
    expect(byId.n).toEqual({ status: 'not_applicable', verified_fields: [] });
    vi.mocked(getVerificationSettings).mockResolvedValue(null);
  });

  it('leaves a signed field hidden by x-show-if out of the ticked fields', async () => {
    const { getVerificationSettings } = await import('@/feature_configs');
    const { itemSchemaProperties, loadVerificationRows } = await import('@/services/verification/records');
    const settings = { enabled: true, level: 'verification', bulk_upload_confirmation: 'mandatory', fields: { required: ['name', 'years'], optional: [] } };
    vi.mocked(getVerificationSettings).mockResolvedValueOnce(settings as never);
    vi.mocked(itemSchemaProperties).mockResolvedValueOnce({ work: { type: 'string' }, years: { type: 'string', 'x-show-if': { work: ['Worked before'] } } });
    vi.mocked(loadVerificationRows).mockResolvedValueOnce(new Map([['v', { active: { attributes: { name: {}, years: {} }, fieldsToCheckAgain: [] } }]]) as never);
    fetchLocalItems.mockImplementation(async () => ({
      meta: { total: 1, limit: 10, offset: 0 },
      items: [
        { item_id: 'v', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', item_network: 'yellow_dot', item_domain: 'student', item_type: 'profile_1.0', item_state: { name: 'A', work: 'Fresher', years: '2 Years' } },
      ],
    }));

    const reply = await callFetch({ query, user: { id: 'user-1' } });

    const [item] = (reply.body as { items: Array<{ verification: unknown }> }).items;
    expect(item?.verification).toEqual({ status: 'verified', verified_fields: ['name'] });
  });

  it('keeps retired items when include_retired is set (login-redirect check)', async () => {
    await callFetch({
      query: { ...query, include_retired: true },
      user: { id: 'user-1' },
    });

    const filters = getCachedLocalItemFetch.mock.calls[0][0] as Record<string, unknown>;
    expect(filters.exclude_retired).toBe(false);
  });

  it('coerces cached string timestamps back into Date instances', async () => {
    const liveDate = new Date('2026-01-02T03:04:05.000Z');
    fetchLocalItems.mockImplementation(async () => ({
      meta: { total: 2, limit: 10, offset: 0 },
      items: [
        { item_id: 'a', created_at: '2026-01-01T00:00:00.000Z', updated_at: liveDate },
        { item_id: 'b', created_at: liveDate, updated_at: '2026-01-03T00:00:00.000Z' },
      ],
    }));

    const reply = await callFetch({ query, user: { id: 'user-1' } });

    const body = reply.body as {
      meta: { total: number };
      items: { item_id: string; created_at: unknown; updated_at: unknown }[];
    };
    expect(body.meta.total).toBe(2);
    for (const item of body.items) {
      expect(item.created_at).toBeInstanceOf(Date);
      expect(item.updated_at).toBeInstanceOf(Date);
    }
    expect((body.items[0].created_at as Date).toISOString()).toBe(
      '2026-01-01T00:00:00.000Z',
    );
    // An already-Date value is passed through by reference, not re-wrapped.
    expect(body.items[0].updated_at).toBe(liveDate);
  });

  it('returns 500 and logs when the cached fetch rejects', async () => {
    getCachedLocalItemFetch.mockImplementation(async () => {
      throw new Error('redis unavailable');
    });

    const reply = await callFetch({ query, user: { id: 'user-1' } });

    expect(reply.statusCode).toBe(500);
    expect(reply.body).toEqual({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch items',
    });
    expect(log.error).toHaveBeenCalledTimes(1);
  });
});
