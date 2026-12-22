import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';

const { itemRow, custody, actionRows, linked } = vi.hoisted(() => ({
  itemRow: vi.fn(),
  custody: vi.fn(),
  actionRows: vi.fn(),
  linked: new Set<string>(),
}));

vi.mock('@/services/items/item_list_query', () => ({ readItemById: (id: string) => itemRow(id) }));
vi.mock('@/services/authz/caller', () => ({
  resolveCaller: (r: { user: { id: string }; subject_scope: { identity_id: string } }) => ({
    kind: 'owner',
    account_id: r.user.id,
    subject_identity_id: r.subject_scope.identity_id,
  }),
  assertCustody: (...a: unknown[]) => custody(...a),
}));
vi.mock('@/services/actions/action_sides', () => ({ readActionSides: (ids: string[]) => actionRows(ids) }));
vi.mock('../subject_scope', () => ({
  isSubjectProfile: async (itemId: string, identityId: string) => identityId === 'idn_child' && linked.has(itemId),
}));

import { checkScopedTarget, childHoldsAction } from '../scoped_target';

const GUARDIAN = 'usr_guardian';
const OWN = '0190a000-0000-7000-8000-0000000000c1';
const SIBLING = '0190a000-0000-7000-8000-0000000000c2';
const ACTION = '0190a000-0000-7000-8000-0000000000d1';

function request(over: { url: string; params?: Record<string, string>; body?: unknown; method?: string }): FastifyRequest {
  return {
    method: over.method ?? 'POST',
    user: { id: GUARDIAN },
    subject_scope: { identity_id: 'idn_child' },
    params: over.params ?? {},
    body: over.body,
    routeOptions: { url: over.url, config: {} },
    log: { error: vi.fn(), warn: vi.fn() },
  } as unknown as FastifyRequest;
}

const action = (sourceItem: string, sourceOwner: string) => ({
  action_id: ACTION,
  action_type: 'apply',
  source: { item_id: sourceItem, network: 'blue_dot', owner: sourceOwner },
  target: { item_id: '0190a000-0000-7000-8000-0000000000e1', network: 'blue_dot', owner: 'usr_employer' },
});

beforeEach(() => {
  itemRow.mockReset();
  custody.mockReset();
  actionRows.mockReset();
  linked.clear();
  linked.add(OWN);
});

describe('checkScopedTarget', () => {
  it("passes the child's own profile", async () => {
    itemRow.mockResolvedValue({ item_id: OWN, created_by: GUARDIAN, custodian_org_id: null });
    custody.mockResolvedValue('ok');
    expect(await checkScopedTarget(request({ url: '/api/v1/items/:item_id', params: { item_id: OWN } }))).toBeNull();
  });

  it("refuses a sibling's or an unknown profile with ITEM_NOT_FOUND", async () => {
    itemRow.mockResolvedValueOnce({ item_id: SIBLING, created_by: GUARDIAN, custodian_org_id: null });
    custody.mockResolvedValueOnce('not_found');
    expect(await checkScopedTarget(request({ url: '/api/v1/items/:item_id', params: { item_id: SIBLING } }))).toMatchObject({
      status: 404,
      error: 'ITEM_NOT_FOUND',
    });
    itemRow.mockResolvedValueOnce(null);
    expect(await checkScopedTarget(request({ url: '/api/v1/items/:item_id', params: { item_id: 'nope' } }))).toMatchObject({
      status: 404,
      error: 'ITEM_NOT_FOUND',
    });
  });

  it('answers 503 when custody cannot be checked', async () => {
    itemRow.mockResolvedValue({ item_id: OWN, created_by: GUARDIAN, custodian_org_id: null });
    custody.mockResolvedValue('unavailable');
    expect(await checkScopedTarget(request({ url: '/api/v1/items/:item_id', params: { item_id: OWN } }))).toMatchObject({
      status: 503,
    });
  });

  it("refuses an action on a sibling's profile or an unknown action with ACTION_NOT_FOUND", async () => {
    actionRows.mockResolvedValueOnce([action(SIBLING, GUARDIAN)]);
    expect(
      await checkScopedTarget(request({ url: '/api/v1/actions/:action_id/status', params: { action_id: ACTION } })),
    ).toMatchObject({ status: 404, error: 'ACTION_NOT_FOUND' });
    actionRows.mockResolvedValueOnce([]);
    expect(
      await checkScopedTarget(request({ url: '/api/v1/actions/:action_id', method: 'GET', params: { action_id: ACTION } })),
    ).toMatchObject({ status: 404, error: 'ACTION_NOT_FOUND' });
  });

  it("passes an action on the child's own profile", async () => {
    actionRows.mockResolvedValue([action(OWN, GUARDIAN)]);
    expect(
      await checkScopedTarget(request({ url: '/api/v1/actions/:action_id/status', params: { action_id: ACTION } })),
    ).toBeNull();
  });

  it("refuses a new action whose source is not the child's profile", async () => {
    itemRow.mockResolvedValue({ item_id: SIBLING, created_by: GUARDIAN, custodian_org_id: null });
    custody.mockResolvedValue('not_found');
    const body = { action_type: 'apply', source_item: { item_id: SIBLING }, target_item: { item_id: OWN } };
    expect(await checkScopedTarget(request({ url: '/api/v1/actions', body }))).toMatchObject({
      status: 404,
      error: 'ITEM_NOT_FOUND',
    });
  });

  it('leaves a batch to the route, which answers per entry', async () => {
    expect(await checkScopedTarget(request({ url: '/api/v1/actions', body: [{ source_item: { item_id: SIBLING } }] }))).toBeNull();
    expect(itemRow).not.toHaveBeenCalled();
  });

  it('checks the profile a consent write names, and refuses account consent outright', async () => {
    itemRow.mockResolvedValue({ item_id: SIBLING, created_by: GUARDIAN, custodian_org_id: null });
    custody.mockResolvedValue('not_found');
    for (const url of ['/api/v1/consent-records', '/api/v1/guardian-sign-offs']) {
      expect(await checkScopedTarget(request({ url, body: { item_id: SIBLING } }))).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    }
    expect(await checkScopedTarget(request({ url: '/api/v1/consent-records', body: { category: 'privacy' } }))).toMatchObject({
      status: 403,
      error: 'SUBJECT_SCOPE_FORBIDDEN',
    });
    expect(await checkScopedTarget(request({ url: '/api/v1/guardian-sign-offs', body: {} }))).toBeNull();
    expect(await checkScopedTarget(request({ url: '/api/v1/consent-records', body: [{ item_id: SIBLING }] }))).toBeNull();
  });
});

describe('childHoldsAction', () => {
  it("holds an action only through the guardian's profile linked to the child", async () => {
    expect(await childHoldsAction(action(OWN, GUARDIAN), GUARDIAN, 'idn_child')).toBe(true);
    expect(await childHoldsAction(action(SIBLING, GUARDIAN), GUARDIAN, 'idn_child')).toBe(false);
    expect(await childHoldsAction(action(OWN, 'usr_other'), GUARDIAN, 'idn_child')).toBe(false);
  });
});
