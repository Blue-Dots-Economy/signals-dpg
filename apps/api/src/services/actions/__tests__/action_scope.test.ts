import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Caller } from '@/services/authz/caller';
import type { CoordinatorScope } from '@/services/authz/profile_reach';
import type { OrgReach } from '@/services/authz/org_reach';
import type { HeldCheckItem } from '@/services/actions/action_scope';

const dbState = vi.hoisted(() => ({ custodians: [] as { custodian: string | null }[] }));

vi.mock('@api/db/postgres/drizzle_config', async () => {
  const { drizzle } = await import('drizzle-orm/node-postgres');
  // A real query builder (never connected) builds the subqueries; the custodian
  // list is the one query the scope awaits.
  const real = drizzle.mock();
  return {
    db: {
      select: real.select.bind(real),
      selectDistinct: () => ({ from: () => ({ where: async () => dbState.custodians }) }),
    },
  };
});
vi.mock('@/services/authz/org_reach', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/authz/org_reach')>()),
  checkOrgReach: vi.fn(),
}));

vi.mock('@/services/authz/subject_scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/authz/subject_scope')>()),
  subjectProfileIds: vi.fn(),
}));

const { actionReadScope } = await import('../action_scope');
const { subjectProfileIds } = await import('@/services/authz/subject_scope');
const { checkOrgReach, ORG_NOT_IN_TREE } = await import('@/services/authz/org_reach');

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
const dialect = new PgDialect();
const ORG = '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a15';
const MINOR_YEAR = new Date().getUTCFullYear() - 15;
const item = (over: Partial<HeldCheckItem>): HeldCheckItem => ({
  item_id: 'i1',
  created_by: 'u1',
  custodian_org_id: null,
  custodian_coordinator_id: null,
  subject_birth_year: null,
  ...over,
});
const org = (
  org_type: 'aggregator' | 'network_service',
  via: 'service' | 'forwarded',
  scope: CoordinatorScope = { kind: 'org' },
): Caller => ({
  kind: 'org',
  org_id: ORG,
  org_type,
  via,
  scope,
});

beforeEach(() => {
  vi.clearAllMocks();
  dbState.custodians = [];
});

describe('actionReadScope', () => {
  it("scopes an owner to the sides their account owns, minors' profiles included", async () => {
    const read = await actionReadScope({ kind: 'owner', account_id: 'u1' }, log);
    if (read.kind !== 'scope') throw new Error(`expected a scope, got ${read.kind}`);
    expect(dialect.sqlToQuery(read.scope.source)).toMatchObject({ sql: '"item_actions"."source_item_owner" = $1', params: ['u1'] });
    expect(dialect.sqlToQuery(read.scope.target).sql).toBe('"item_actions"."target_item_owner" = $1');
    expect(read.holds(item({ created_by: 'u1', subject_birth_year: MINOR_YEAR }))).toBe(true);
    expect(read.holds(item({ created_by: 'u2' }))).toBe(false);
    expect(checkOrgReach).not.toHaveBeenCalled();
  });

  it('lets a network_service org on its own token hold any adult profile, without checking the tree', async () => {
    const read = await actionReadScope(org('network_service', 'service'), log);
    if (read.kind !== 'scope') throw new Error(`expected a scope, got ${read.kind}`);
    expect(read.holds(item({ custodian_org_id: null }))).toBe(true);
    expect(read.holds(item({ subject_birth_year: MINOR_YEAR }))).toBe(false);
    const source = dialect.sqlToQuery(read.scope.source).sql;
    expect(source).toContain('exists');
    expect(source).not.toContain('"custodian_org_id" in');
    expect(checkOrgReach).not.toHaveBeenCalled();
  });

  it('holds only the adult profiles in the custody of the custodians the org reaches', async () => {
    const reached = '1c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a10';
    const outside = '2c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a10';
    const gone = '3c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a10';
    dbState.custodians = [{ custodian: reached }, { custodian: outside }, { custodian: gone }, { custodian: null }];
    const answers: Record<string, OrgReach> = {
      [reached]: { kind: 'reach', via: 'ancestor' },
      [outside]: { kind: 'no_reach' },
      [gone]: { kind: 'unavailable', reason: ORG_NOT_IN_TREE },
    };
    vi.mocked(checkOrgReach).mockImplementation(async ({ custodianOrgId }) => answers[custodianOrgId] ?? { kind: 'no_reach' });

    const read = await actionReadScope(org('aggregator', 'forwarded'), log);
    if (read.kind !== 'scope') throw new Error(`expected a scope, got ${read.kind}`);
    expect(checkOrgReach).toHaveBeenCalledTimes(3);
    expect(read.holds(item({ custodian_org_id: reached }))).toBe(true);
    expect(read.holds(item({ custodian_org_id: reached, subject_birth_year: MINOR_YEAR }))).toBe(false);
    expect(read.holds(item({ custodian_org_id: outside }))).toBe(false);
    expect(read.holds(item({ custodian_org_id: null }))).toBe(false);
    const target = dialect.sqlToQuery(read.scope.target);
    expect(target.sql).toContain('"custodian_org_id" in');
    expect(target.params).toContain(reached);
    expect(target.params).not.toContain(outside);
  });

  it("holds only a coordinator's own adult profiles, not a colleague's in the same org", async () => {
    const coordinator_id = '4c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a10';
    const read = await actionReadScope(org('aggregator', 'service', { kind: 'coordinator', coordinator_id }), log);
    if (read.kind !== 'scope') throw new Error(`expected a scope, got ${read.kind}`);
    const own = { custodian_org_id: ORG, custodian_coordinator_id: coordinator_id };
    expect(read.holds(item(own))).toBe(true);
    expect(read.holds(item({ ...own, subject_birth_year: MINOR_YEAR }))).toBe(false);
    expect(read.holds(item({ ...own, custodian_coordinator_id: '5c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a10' }))).toBe(false);
    const target = dialect.sqlToQuery(read.scope.target);
    expect(target.sql).toContain('"custodian_coordinator_id" = ');
    expect(target.params).toEqual(expect.arrayContaining([ORG, coordinator_id]));
    expect(checkOrgReach).not.toHaveBeenCalled();
  });

  it('holds nothing when an aggregator call names no coordinator', async () => {
    expect(await actionReadScope(org('aggregator', 'service', { kind: 'missing' }), log)).toEqual({ kind: 'none' });
  });

  it('checks many custodians in bounded batches', async () => {
    dbState.custodians = Array.from({ length: 20 }, (_, i) => ({ custodian: `c-${i}` }));
    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'reach', via: 'custodian' });
    const read = await actionReadScope(org('network_service', 'forwarded'), log);
    expect(read.kind).toBe('scope');
    expect(checkOrgReach).toHaveBeenCalledTimes(20);
  });

  it('holds nothing when the org reaches no custodian', async () => {
    dbState.custodians = [{ custodian: 'c-1' }];
    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'no_reach' });
    expect(await actionReadScope(org('aggregator', 'service'), log)).toEqual({ kind: 'none' });
  });

  it('is unavailable when the org tree is down', async () => {
    dbState.custodians = [{ custodian: 'c-1' }, { custodian: 'c-2' }];
    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'unavailable', reason: 'opa timeout' });
    expect(await actionReadScope(org('aggregator', 'service'), log)).toEqual({ kind: 'unavailable' });
  });

  it('limits a child session to the guardian profiles linked to the child', async () => {
    vi.mocked(subjectProfileIds).mockResolvedValue(new Set(['i1']));
    const read = await actionReadScope({ kind: 'owner', account_id: 'u1', subject_identity_id: 'ident-1' }, log);
    if (read.kind !== 'scope') throw new Error('expected a scope');
    const source = dialect.sqlToQuery(read.scope.source);
    const target = dialect.sqlToQuery(read.scope.target);
    expect(source.sql).toContain('"item_actions"."source_item_owner" = $1');
    expect(source.sql).toContain('"item_actions"."source_item_id"');
    expect(source.params).toEqual(['u1', 'subject', 'ident-1']);
    expect(target.sql).toContain('"item_actions"."target_item_id"');
    expect(read.holds(item({}))).toBe(true);
    expect(read.holds(item({ item_id: 'sibling' }))).toBe(false);
    expect(read.holds(item({ created_by: 'u2' }))).toBe(false);
    expect(checkOrgReach).not.toHaveBeenCalled();
  });
});
