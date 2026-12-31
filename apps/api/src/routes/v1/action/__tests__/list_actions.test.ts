import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import fastifyQs from 'fastify-qs';
import { sql } from 'drizzle-orm';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { ActionViewRow } from '@/services/actions/action_view';
import type { ActionReadScope } from '@/services/actions/action_scope';
import type { Caller } from '@/services/authz/caller';

// Each awaited db query takes the next answer from `queue`, in call order.
const { dbState } = vi.hoisted(() => ({ dbState: { queue: [] as unknown[][], selects: 0 } }));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const chain = (): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            const next = dbState.queue.shift() ?? [];
            return (resolve: (v: unknown) => unknown) => resolve(next);
          }
          return () => chain();
        },
      },
    );
  return {
    db: {
      select: () => {
        dbState.selects += 1;
        return chain();
      },
    },
  };
});

const callerState = vi.hoisted(() => ({ caller: { kind: 'none' } as Caller | { kind: 'none' } }));
vi.mock('@/services/authz/caller', () => ({ resolveCaller: () => callerState.caller }));
vi.mock('@/services/actions/action_scope', () => ({ actionReadScope: vi.fn() }));
vi.mock('@/services/actions/action_view', () => ({ buildActionView: vi.fn() }));
vi.mock('@/services/actions/owned_action_counts', () => ({ countScopedActionsForViews: vi.fn() }));

const { list_actions } = await import('../list_actions');
const { actionReadScope } = await import('@/services/actions/action_scope');
const { buildActionView } = await import('@/services/actions/action_view');
const { countScopedActionsForViews } = await import('@/services/actions/owned_action_counts');
const { encodeActionCursor, decodeActionCursor } = await import('@/services/actions/action_cursor');

const OWNER = '0a6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a13';
const ITEM = '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a11';
const OTHER_ITEM = '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a99';
const AT = new Date('2026-12-01T10:00:00Z');
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const key = (n: number) => `2026-12-01T10:00:0${n}.000000Z`;

type Row = ActionViewRow & { updated_at_key: string; viewer_source: boolean; viewer_target: boolean };
const row = (n: number, over: Partial<Row> = {}): Row => ({
  action_id: id(n),
  action_type: 'apply',
  action_status: 'pending',
  update_count: 0,
  version: 1,
  partition_network: 'blue_dot',
  source_item_network: 'blue_dot',
  source_item_domain: 'seeker',
  source_item_type: 'profile_1.0',
  source_item_id: ITEM,
  source_item_instance_url: 'http://localhost',
  source_item_owner: OWNER,
  target_item_network: 'blue_dot',
  target_item_domain: 'provider',
  target_item_type: 'job_posting_1.0',
  target_item_id: OTHER_ITEM,
  target_item_instance_url: 'http://localhost',
  target_item_owner: null,
  performed_by_org_id: null,
  performed_by_coordinator_id: null,
  performed_by_service_user_id: null,
  requirements_snapshot: {},
  remarks: null,
  match_score: null,
  created_by: null,
  updated_by: null,
  created_at: AT,
  updated_at: AT,
  updated_at_key: key(n),
  viewer_source: true,
  viewer_target: false,
  ...over,
});

const distances = new Map<string, number | null>();
const view = {
  resolveRevealStatuses: vi.fn(async () => {}),
  passesFacets: vi.fn(async (_r: Row) => true),
  passesSearch: vi.fn((_r: Row) => true),
  counterpartyFor: vi.fn(async (r: Row) => ({ network: 'blue_dot', domain: 'provider', item_type: 'job_posting_1.0', column_fields: { title: r.action_id } })),
  displayName: vi.fn((itemId: string) => (itemId === ITEM ? 'Asha' : 'Acme')),
  ownershipRoles: vi.fn(() => ['initiated']),
  distanceFor: vi.fn((r: Row) => distances.get(r.action_id) ?? null),
  getNetworkConfig: vi.fn(),
};

const ownerScope: ActionReadScope = {
  kind: 'scope',
  scope: { source: sql`source_owner`, target: sql`target_owner` },
  holds: (item) => item.created_by === OWNER,
};

async function list(query = '') {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifyQs, {});
  await app.register(list_actions, { prefix: '/actions' });
  return app.inject({ method: 'GET', url: `/actions${query}` });
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.queue = [];
  dbState.selects = 0;
  distances.clear();
  callerState.caller = { kind: 'owner', account_id: OWNER };
  vi.mocked(actionReadScope).mockResolvedValue(ownerScope);
  vi.mocked(buildActionView).mockResolvedValue(view as never);
  view.passesFacets.mockResolvedValue(true);
  view.passesSearch.mockReturnValue(true);
});

describe('GET /actions', () => {
  it('refuses a service caller acting for no org', async () => {
    callerState.caller = { kind: 'none' };
    const res = await list();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'MISSING_ACTING_ORG' });
  });

  it('refuses a cursor issued for another sort', async () => {
    const res = await list(`?sort=recent&cursor=${encodeActionCursor('oldest', { t: key(1), i: id(1) })}`);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'INVALID_CURSOR' });
    expect(actionReadScope).not.toHaveBeenCalled();
  });

  it('answers 503 when the org tree cannot say what the caller holds', async () => {
    vi.mocked(actionReadScope).mockResolvedValue({ kind: 'unavailable' });
    const res = await list();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'PERMISSIONS_UNAVAILABLE' });
  });

  it('answers 404 when a named profile is not one the caller acts from', async () => {
    dbState.queue = [[{ item_id: ITEM, created_by: OWNER, custodian_org_id: null, subject_birth_year: null }, { item_id: OTHER_ITEM, created_by: 'someone', custodian_org_id: null, subject_birth_year: null }]];
    const res = await list(`?item_ids[0]=${ITEM}&item_ids[1]=${OTHER_ITEM}`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'ITEM_NOT_FOUND' });
  });

  it('answers an empty page, with a zero total, to an org that holds nothing', async () => {
    callerState.caller = { kind: 'org', org_id: 'o1', org_type: 'aggregator', via: 'service', scope: { kind: 'org' } };
    vi.mocked(actionReadScope).mockResolvedValue({ kind: 'none' });
    const res = await list('?include=total');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: [], total: 0 });
    expect(dbState.selects).toBe(0);
  });

  it('refuses a named profile to an org that holds nothing', async () => {
    vi.mocked(actionReadScope).mockResolvedValue({ kind: 'none' });
    dbState.queue = [[{ item_id: ITEM, created_by: OWNER, custodian_org_id: null, subject_birth_year: null }]];
    const res = await list(`?item_id=${ITEM}`);
    expect(res.statusCode).toBe(404);
  });

  it('pages in SQL and returns a cursor for the next page', async () => {
    // limit + 1 rows come back: there is a next page.
    dbState.queue = [[row(3), row(2), row(1)]];
    const res = await list('?limit=2');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.map((a: { action_id: string }) => a.action_id)).toEqual([id(3), id(2)]);
    expect(body.data[0]).toMatchObject({ source_item_name: 'Asha', target_item_name: 'Acme', ownership_roles: ['initiated'], distance_m: null });
    expect(body.data[0]).not.toHaveProperty('updated_at_key');
    expect(body.data[0]).not.toHaveProperty('viewer_source');
    expect(body).not.toHaveProperty('total');
    expect(decodeActionCursor(body.next_cursor, 'recent')).toEqual({ t: key(2), i: id(2) });
    expect(view.resolveRevealStatuses).toHaveBeenCalledWith([expect.objectContaining({ action_id: id(3) }), expect.objectContaining({ action_id: id(2) })]);
    const options = vi.mocked(buildActionView).mock.calls[0]?.[1];
    expect(options?.revealPrivateNames).toBe(true);
    expect(options?.sidesOf(row(3))).toEqual({ source: true, target: false });
    expect(options?.sidesOf(row(9))).toEqual({ source: false, target: false });
  });

  it('omits the cursor on the last page and counts the total', async () => {
    dbState.queue = [[row(1)], [{ n: '7' }]];
    const res = await list(`?limit=2&include=total&cursor=${encodeActionCursor('recent', { t: key(5), i: id(5) })}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('next_cursor');
    expect(res.json().total).toBe(7);
  });

  it('adds column fields per row and the saved-view counts', async () => {
    dbState.queue = [[row(1)]];
    vi.mocked(countScopedActionsForViews).mockResolvedValue({ all: 1, needs_response: 0, ready_to_export: 0, sent: 1 });
    const res = await list('?include=column_fields,counts');
    expect(res.statusCode).toBe(200);
    expect(res.json().data[0].counterparty).toMatchObject({ column_fields: { title: id(1) } });
    expect(res.json().counts).toEqual({ all: 1, needs_response: 0, ready_to_export: 0, sent: 1 });
  });

  it('pages distance in memory, nearest first, and resumes after the cursor', async () => {
    distances.set(id(1), 500).set(id(2), 100).set(id(3), null).set(id(4), 300);
    dbState.queue = [[row(1), row(2), row(3), row(4)]];
    const first = await list('?sort=distance&limit=2');
    expect(first.statusCode).toBe(200);
    expect(first.json().data.map((a: { action_id: string }) => a.action_id)).toEqual([id(2), id(4)]);
    expect(first.json().total).toBe(4);

    dbState.queue = [[row(1), row(2), row(3), row(4)]];
    const second = await list(`?sort=distance&limit=2&cursor=${first.json().next_cursor}`);
    expect(second.json().data.map((a: { action_id: string }) => a.action_id)).toEqual([id(1), id(3)]);
    expect(second.json()).not.toHaveProperty('next_cursor');
  });

  it('filters by q and facets in memory', async () => {
    dbState.queue = [[row(1), row(2), row(3)]];
    view.passesSearch.mockImplementation((r: Row) => r.action_id !== id(2));
    view.passesFacets.mockImplementation(async (r: Row) => r.action_id !== id(3));
    const res = await list('?q=asha&facets[0][field]=skills&facets[0][values][0]=maths');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((a: { action_id: string }) => a.action_id)).toEqual([id(1)]);
    expect(res.json().total).toBe(1);
    // A search resolves reveal statuses before matching names, then again for the page.
    expect(view.resolveRevealStatuses).toHaveBeenCalledTimes(2);
  });

  it('masks private names for an org caller', async () => {
    callerState.caller = { kind: 'org', org_id: 'o1', org_type: 'aggregator', via: 'service', scope: { kind: 'org' } };
    dbState.queue = [[]];
    const res = await list();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: [] });
    expect(vi.mocked(buildActionView).mock.calls[0]?.[1].revealPrivateNames).toBe(false);
  });
});
