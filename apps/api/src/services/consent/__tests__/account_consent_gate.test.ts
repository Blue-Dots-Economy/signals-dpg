import { beforeEach, describe, expect, it, vi } from 'vitest';

const rows: unknown[][] = [];
const chain = (): Record<string, unknown> => {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where']) c[m] = () => c;
  c.orderBy = async () => rows.shift() ?? [];
  return c;
};
vi.mock('@api/db/postgres/drizzle_config', () => ({ db: { selectDistinctOn: () => chain() } }));

const { accountConsentWithdrawn, withdrawnConsentRefusal } = await import('../account_consent_gate');

beforeEach(() => {
  rows.length = 0;
});

describe('account consent gate (#1061 §2g)', () => {
  it('blocks writes while the latest terms or privacy row is a withdrawal', async () => {
    rows.push([{ decision: 'given' }, { decision: 'withdrawn' }]);
    expect(await accountConsentWithdrawn('a', 'blue_dot')).toBe(true);
    rows.push([{ decision: 'withdrawn' }]);
    expect(await withdrawnConsentRefusal('a', 'blue_dot')).toMatchObject({ status: 422, error: 'CONSENT_REQUIRED' });
  });

  it('lets writes through once given again, or when nothing was ever recorded', async () => {
    rows.push([{ decision: 'given' }, { decision: 'given' }]);
    expect(await withdrawnConsentRefusal('a', 'blue_dot')).toBeNull();
    rows.push([]);
    expect(await withdrawnConsentRefusal('a', 'blue_dot')).toBeNull();
  });
});
