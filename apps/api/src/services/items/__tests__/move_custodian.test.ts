import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The outcomes of a custodian move, without a database. The integration test
 * (`move_custodian.integration.test.ts`) proves the rows and metrics change;
 * this one pins which outcome each lookup result gives and that only a real
 * move takes the custody locks and writes.
 */

const selectResults: unknown[][] = [];
const updates: unknown[] = [];
const lockCustody = vi.fn(async () => {});

const chain = (rows: unknown[]) => {
  const q = {
    from: () => q,
    where: () => q,
    for: () => q,
    limit: async () => rows,
  };
  return q;
};

const tx = {
  select: () => chain(selectResults.shift() ?? []),
  update: () => ({
    set: (values: unknown) => ({
      where: async () => {
        updates.push(values);
      },
    }),
  }),
};

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) },
}));
vi.mock('@/services/metrics/custody_lock', () => ({ lockCustody }));

const { moveCustodian } = await import('../move_custodian.js');

const input = {
  item_network: 'blue_dot',
  item_domain: 'student',
  item_type: 'profile_1.0',
  item_id: '018f0000-0000-7000-8000-000000000001',
  to_org_id: '018f0000-0000-7000-8000-0000000000bb',
  to_coordinator_id: '018f0000-0000-7000-8000-0000000000c1',
};
const OLD = '018f0000-0000-7000-8000-0000000000aa';

beforeEach(() => {
  selectResults.length = 0;
  updates.length = 0;
  lockCustody.mockClear();
});

describe('moveCustodian', () => {
  it('reports a missing profile', async () => {
    selectResults.push([]);
    expect(await moveCustodian(input, 'account:test')).toEqual({ kind: 'not_found' });
  });

  it('refuses a retired profile', async () => {
    selectResults.push([{ custodian_org_id: OLD, lifecycle_status: 'retired' }]);
    expect(await moveCustodian(input, 'account:test')).toEqual({ kind: 'retired' });
    expect(lockCustody).not.toHaveBeenCalled();
  });

  it('changes nothing when the target already holds the profile', async () => {
    selectResults.push(
      [{ custodian_org_id: input.to_org_id, custodian_coordinator_id: input.to_coordinator_id, lifecycle_status: 'live' }],
    );
    expect(await moveCustodian(input, 'account:test')).toEqual({ kind: 'unchanged', from_org_id: input.to_org_id });
    expect(updates).toHaveLength(0);
  });

  it('moves the profile between two coordinators of one org', async () => {
    selectResults.push([{ custodian_org_id: input.to_org_id, custodian_coordinator_id: OLD, lifecycle_status: 'live' }]);
    expect(await moveCustodian(input, 'account:test')).toMatchObject({ kind: 'moved', from_org_id: input.to_org_id });
    expect(updates[0]).toMatchObject({ custodian_coordinator_id: input.to_coordinator_id });
  });

  it('locks both orgs, moves the profile and its metrics row, and marks the new org stale', async () => {
    selectResults.push([{ custodian_org_id: OLD, lifecycle_status: 'live' }]);
    expect(await moveCustodian(input, 'account:test')).toEqual({ kind: 'moved', from_org_id: OLD, to_org_id: input.to_org_id });
    expect(lockCustody).toHaveBeenCalledWith(tx, [OLD, input.to_org_id], 'student');
    expect(updates).toHaveLength(3);
    expect(updates[0]).toMatchObject({ custodian_org_id: input.to_org_id, custodian_coordinator_id: input.to_coordinator_id, updated_by: 'account:test', version: expect.anything() });
    expect(updates[1]).toEqual({ onboardedByOrgId: input.to_org_id, onboardedByCoordinatorId: input.to_coordinator_id });
  });

  it('locks only the new org when the profile had no custodian', async () => {
    selectResults.push([{ custodian_org_id: null, lifecycle_status: 'draft' }]);
    expect(await moveCustodian(input, 'account:test')).toEqual({ kind: 'moved', from_org_id: null, to_org_id: input.to_org_id });
    expect(lockCustody).toHaveBeenCalledWith(tx, [input.to_org_id], 'student');
  });
});
