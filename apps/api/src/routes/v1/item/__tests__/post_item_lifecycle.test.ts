import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { and, eq } from 'drizzle-orm';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { ItemReadRow } from '@/services/items/item_list_query';

/** The `member` lookup: the rows it finds, or the error it fails with. */
const memberLookup = vi.fn<(where: unknown) => Promise<unknown[]>>();
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { select: () => ({ from: () => ({ where: (where: unknown) => ({ limit: () => memberLookup(where) }) }) }) },
}));
vi.mock('@/services/items/item_list_query', () => ({ readItemById: vi.fn() }));
vi.mock('@/services/items/change_lifecycle', () => ({ changeItemLifecycle: vi.fn(), LIFECYCLE_REFUSAL_MESSAGES: {} }));
vi.mock('@/services/idempotency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/idempotency')>()),
  findStoredResponse: vi.fn(async () => ({ kind: 'none' })),
  saveResponse: vi.fn(),
}));

const { authConfig } = await import('@/config');
const { member } = await import('@api/db/postgres/schema/auth');
const { readItemById } = await import('@/services/items/item_list_query');
const { changeItemLifecycle } = await import('@/services/items/change_lifecycle');
const { findStoredResponse, saveResponse } = await import('@/services/idempotency');
const { post_item_lifecycle } = await import('../post_item_lifecycle');

const ITEM = '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a11';
const OWNER = '0a6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a13';
const SERVICE_ACCOUNT = '0a6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a99';
const AGGREGATOR = '0b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a01';
const COORDINATOR = '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a02';
const SERVICE_ORG = 'org-ns';

const row: ItemReadRow = {
  item_network: 'blue_dot',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  item_id: ITEM,
  item_instance_url: 'http://localhost:2742',
  item_schema_url: 'http://localhost:2742/schema/profile_1.0',
  item_state: { name: 'A***' },
  item_private_state: '',
  item_locations: [],
  created_by: OWNER,
  created_at: new Date('2026-12-01T10:00:00Z'),
  updated_at: new Date('2026-12-01T10:00:00Z'),
  lifecycle_status: 'live',
  verification_status: 'pending',
  verified_fields: [],
  source_id: null,
  custodian_org_id: AGGREGATOR,
  custodian_coordinator_id: COORDINATOR,
  updated_by: null,
  version: 4,
  subject_birth_year: null,
  created_at_key: '2026-12-01T10:00:00.000000Z',
};

const user = (id: string) => ({ id, name: 'U', email: 'u@example.org' });
const serviceFor = (org_id: string, org_type: 'aggregator' | 'network_service') => ({
  user: user(SERVICE_ACCOUNT),
  service_client_id: 'some-dpg',
  acting_org: { org_id, org_type, service_user_id: SERVICE_ACCOUNT },
});
const service = serviceFor(SERVICE_ORG, 'network_service');

/** Sends the change as `caller`: the request fields the auth and acting-org hooks set. */
async function change(caller: object, action = 'pause', headers: Record<string, string> = {}, itemId = ITEM) {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (request) => {
    Object.assign(request, caller);
  });
  await app.register(post_item_lifecycle);
  return app.inject({ method: 'POST', url: `/${itemId}/lifecycle`, headers, payload: { action } });
}

const setGrantEnforced = (enforced: boolean) => Object.assign(authConfig, { acting_org_claim_enforced: enforced });

const expectRefused = (res: Awaited<ReturnType<typeof change>>) => {
  expect(res.statusCode, res.body).toBe(403);
  expect(res.headers['content-type']).toContain('application/problem+json');
  expect(res.json()).toMatchObject({ status: 403, code: 'acting_org_not_member', error: 'ACTING_ORG_NOT_MEMBER' });
  expect(readItemById).not.toHaveBeenCalled();
  expect(changeItemLifecycle).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  setGrantEnforced(false);
  memberLookup.mockResolvedValue([]);
  vi.mocked(readItemById).mockResolvedValue(row);
  vi.mocked(changeItemLifecycle).mockImplementation(async (input) => {
    const changed = { ...row, lifecycle_status: 'paused' as const };
    const tx = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [changed] }) }) }) };
    const result = { ...changed, previous_status: 'live' as const, retired: false, counterparties: [] };
    await input.onChanged?.(tx as never, result);
    return result;
  });
});

describe('POST /items/{item_id}/lifecycle: the network_service org a service names', () => {
  it.each(['pause', 'unpause', 'retire'])('refuses %s from an account that is not a member of it', async (action) => {
    expectRefused(await change(service, action));
  });

  it('looks for the membership of that account in that organisation', async () => {
    await change(service);
    expect(memberLookup).toHaveBeenCalledWith(
      and(eq(member.userId, SERVICE_ACCOUNT), eq(member.organizationId, SERVICE_ORG)),
    );
  });

  it('gives a non-member the same answer for an item that does not exist', async () => {
    vi.mocked(readItemById).mockResolvedValue(null);
    expectRefused(await change(service, 'pause', {}, '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a00'));
  });

  it('lets a member change the item', async () => {
    memberLookup.mockResolvedValue([{ id: 'mem_1' }]);
    const res = await change(service);
    expect(res.statusCode, res.body).toBe(200);
    expect(changeItemLifecycle).toHaveBeenCalledOnce();
  });

  it('refuses the call when the membership cannot be read', async () => {
    memberLookup.mockRejectedValue(new Error('db down'));
    const res = await change(service);
    expect(res.statusCode, res.body).toBe(500);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(readItemById).not.toHaveBeenCalled();
    expect(changeItemLifecycle).not.toHaveBeenCalled();
  });

  it('neither stores the refusal under an Idempotency-Key nor replays an earlier answer', async () => {
    vi.mocked(findStoredResponse).mockResolvedValue({ kind: 'replay', status: 200, body: { version: 5 } });
    const res = await change(service, 'pause', { 'idempotency-key': 'k-1' });
    expectRefused(res);
    expect(res.headers).not.toHaveProperty('idempotent-replayed');
    expect(findStoredResponse).not.toHaveBeenCalled();
    expect(saveResponse).not.toHaveBeenCalled();
  });

  describe('with a token grant', () => {
    it('accepts an enforced grant that names the organisation', async () => {
      setGrantEnforced(true);
      const res = await change({ ...service, acting_org_grant: ['org-other', SERVICE_ORG] });
      expect(res.statusCode, res.body).toBe(200);
    });

    it.each([
      ['is not enforced (ACTING_ORG_SOURCE=header)', false, [SERVICE_ORG]],
      ['is a wildcard, which names no organisation', true, ['*']],
      ['is missing', true, undefined],
    ])('needs the membership when the grant %s', async (_why, enforced, grant) => {
      setGrantEnforced(enforced);
      expectRefused(await change({ ...service, acting_org_grant: grant }));

      memberLookup.mockResolvedValue([{ id: 'mem_1' }]);
      const res = await change({ ...service, acting_org_grant: grant });
      expect(res.statusCode, res.body).toBe(200);
    });
  });
});

describe('POST /items/{item_id}/lifecycle: callers the membership rule leaves alone', () => {
  const coordinator = { 'x-acting-coordinator-id': COORDINATOR };
  it.each([
    ['a signed-in owner', { user: user(OWNER) }, {}],
    ['a service acting for an aggregator', serviceFor(AGGREGATOR, 'aggregator'), coordinator],
    [
      'a forwarded coordinator',
      { ...serviceFor(AGGREGATOR, 'aggregator'), forwarded_user: { sub: 's', user_id: COORDINATOR, azp: 'portal', roles: [] } },
      {},
    ],
  ])('%s changes the item with no membership lookup', async (_who, caller, headers) => {
    const res = await change(caller, 'pause', headers);
    expect(res.statusCode, res.body).toBe(200);
    expect(memberLookup).not.toHaveBeenCalled();
  });
});
