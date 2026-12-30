/**
 * Unit tests for default-aggregator resolution + tagging (SS-3, #640).
 *
 * The column these functions read decides who may decrypt an inbound
 * population's PII, so the behaviours pinned here are the safety ones: the
 * write-once tagging, and "no default nominated" as a normal state. Defaults
 * are per binding, so a seeker aggregator and a provider aggregator coexist.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const dbState = {
  /** Rows the user lookup returns. */
  userRows: [] as Array<{ onboardedByOrgId: string | null }>,
  /** Rows the tagging UPDATE ... RETURNING reports as written. */
  taggedRows: [] as Array<{ id: string }>,
  /** Every SQL object handed to `execute`, so we can assert on the query. */
  executed: [] as unknown[],
};

const DEFAULT = vi.hoisted(() => ({
  org_id: '11111111-1111-4111-8111-111111111111',
  coordinator_id: '22222222-2222-4222-8222-222222222222',
}));
vi.mock('@/config', () => ({
  apiConfig: { served_domains: [], default_aggregators: new Map([['blue_dot/seeker', DEFAULT]]) },
}));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const execute = vi.fn(async (query: unknown) => {
    dbState.executed.push(query);
    return { rows: dbState.taggedRows };
  });
  return { db: { execute } };
});

// The real store imports the schemas package; the stand-in serves `userRows`.
vi.mock('@/services/accounts/account_store', () => ({
  findAccountById: async () => dbState.userRows[0] ?? null,
}));

const { db } = await import('@api/db/postgres/drizzle_config');
const {
  bindingKey,
  defaultAggregatorFor,
  tagUserWithDefaultAggregator,
  resolveOwnerGateContext,
} = await import('../default_aggregator.js');

beforeEach(() => {
  dbState.userRows = [];
  dbState.taggedRows = [];
  dbState.executed = [];
  vi.clearAllMocks();
});

describe('bindingKey', () => {
  it('is network-qualified, matching served_domain_guard', () => {
    expect(bindingKey('blue_dot', 'seeker')).toBe('blue_dot/seeker');
  });
});

describe('defaultAggregatorFor', () => {
  it('gives the org and coordinator configured for this binding only', () => {
    expect(defaultAggregatorFor('blue_dot', 'seeker')).toEqual(DEFAULT);
    expect(defaultAggregatorFor('blue_dot', 'provider')).toBeNull();
  });
});

describe('tagUserWithDefaultAggregator', () => {
  it('reports tagged when the guarded UPDATE wrote a row', async () => {
    dbState.taggedRows = [{ id: 'user_1' }];
    await expect(
      tagUserWithDefaultAggregator(db, 'user_1', 'blue_dot', 'seeker', 'account:user_1'),
    ).resolves.toEqual({ tagged: true });
  });

  it('reports not tagged when it matched no rows', async () => {
    dbState.taggedRows = [];
    await expect(
      tagUserWithDefaultAggregator(db, 'user_1', 'blue_dot', 'seeker', 'account:user_1'),
    ).resolves.toEqual({ tagged: false });
  });

  it('is a single statement, not resolve-then-write', async () => {
    dbState.taggedRows = [{ id: 'user_1' }];
    await tagUserWithDefaultAggregator(db, 'user_1', 'blue_dot', 'seeker', 'account:user_1');
    expect(dbState.executed).toHaveLength(1);
  });

  it('guards on IS NULL so the tag is write-once, and writes both ids', async () => {
    dbState.taggedRows = [{ id: 'user_1' }];
    await tagUserWithDefaultAggregator(db, 'user_1', 'blue_dot', 'seeker', 'account:user_1');
    const stmt = JSON.stringify(dbState.executed[0]);
    expect(stmt).toContain('onboarded_by_org_id IS NULL');
    expect(stmt).toContain(DEFAULT.org_id);
    expect(stmt).toContain(DEFAULT.coordinator_id);
  });

  it("records the default's coordinator on the account in the same guarded UPDATE", async () => {
    dbState.taggedRows = [{ id: 'user_1' }];
    await tagUserWithDefaultAggregator(db, 'user_1', 'blue_dot', 'seeker', 'account:user_1');
    expect(JSON.stringify(dbState.executed[0])).toContain('onboarded_by_coordinator_id = ');
  });

  it('writes nothing when the binding has no default', async () => {
    await expect(
      tagUserWithDefaultAggregator(db, 'user_1', 'blue_dot', 'provider', 'account:user_1'),
    ).resolves.toEqual({ tagged: false });
    expect(dbState.executed).toHaveLength(0);
  });

  it('bumps the version and names the actor on every write', async () => {
    dbState.taggedRows = [{ id: 'user_1' }];
    await tagUserWithDefaultAggregator(db, 'user_1', 'blue_dot', 'seeker', 'account:user_1');
    const stmt = JSON.stringify(dbState.executed[0]);
    expect(stmt).toContain('UPDATE users');
    expect(stmt).toContain('version       = version + 1');
    expect(stmt).toContain('account:user_1');
  });

  // A participant onboarded months ago already carries a real onboarded_at, and
  // item_metrics.age_days / profile_status derive from it — overwriting would
  // resurface a dormant user as brand new.
  it('coalesces onboarded_at and onboarded_via rather than overwriting', async () => {
    dbState.taggedRows = [{ id: 'user_1' }];
    await tagUserWithDefaultAggregator(db, 'user_1', 'blue_dot', 'seeker', 'account:user_1');
    const stmt = JSON.stringify(dbState.executed[0]);
    expect(stmt).toContain("coalesce(onboarded_via, 'self')");
    expect(stmt).toContain('coalesce(onboarded_at, now())');
  });
});

describe('resolveOwnerGateContext', () => {
  it('reports an owned user with a resolved default', () => {
    dbState.userRows = [{ onboardedByOrgId: 'org_agg_1' }];
    return expect(resolveOwnerGateContext(db, 'user_1', 'blue_dot', 'seeker')).resolves.toEqual({
      has_owner: true,
      default_configured: true,
    });
  });

  it('reports an unowned user', () => {
    dbState.userRows = [{ onboardedByOrgId: null }];
    return expect(resolveOwnerGateContext(db, 'user_1', 'blue_dot', 'seeker')).resolves.toEqual({
      has_owner: false,
      default_configured: true,
    });
  });

  it('reports no default for a binding without one, so the gate stays inert', () => {
    dbState.userRows = [{ onboardedByOrgId: null }];
    return expect(resolveOwnerGateContext(db, 'user_1', 'blue_dot', 'provider')).resolves.toEqual({
      has_owner: false,
      default_configured: false,
    });
  });

  it('treats a missing user row as unowned (fail closed)', () => {
    dbState.userRows = [];
    return expect(resolveOwnerGateContext(db, 'user_1', 'blue_dot', 'seeker')).resolves.toEqual({
      has_owner: false,
      default_configured: true,
    });
  });
});
