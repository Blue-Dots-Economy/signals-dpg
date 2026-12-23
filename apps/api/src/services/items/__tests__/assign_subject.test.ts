import { beforeEach, describe, expect, it, vi } from 'vitest';

const { state } = vi.hoisted(() => ({
  state: { itemRows: [] as unknown[], txError: null as unknown, executed: 0 },
}));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const tx = {
    execute: async () => {
      state.executed += 1;
    },
    select: () => ({ from: () => ({ where: () => ({ limit: async () => state.itemRows }) }) }),
  };
  return {
    db: {
      transaction: async (fn: (t: typeof tx) => unknown) => {
        if (state.txError) throw state.txError;
        return fn(tx);
      },
    },
  };
});
vi.mock('@/services/accounts/account_store', () => ({ findChildIdentityOfAccount: vi.fn() }));
vi.mock('@/services/items/profile_contacts', () => ({ assignSubjectProfile: vi.fn() }));

const { assignProfileToChild } = await import('../assign_subject.js');
const { findChildIdentityOfAccount } = await import('@/services/accounts/account_store');
const { assignSubjectProfile } = await import('@/services/items/profile_contacts');

const ITEM = '018f0000-0000-7000-8000-000000000001';
const input = { itemId: ITEM, identityId: 'identity-1', guardianId: 'guardian-1', actor: 'account:guardian-1' };
const MINOR_YEAR = new Date().getUTCFullYear() - 12;
const ref = { itemId: ITEM, itemNetwork: 'blue_dot', itemDomain: 'seeker', itemType: 'profile_1.0' };
const profile = (over: Record<string, unknown> = {}) => ({
  ...ref,
  lifecycleStatus: 'draft',
  subjectBirthYear: MINOR_YEAR,
  ...over,
});
const child = { id: 'identity-1', userId: 'guardian-1', role: 'child' as const, subjectContactId: 'contact-child' };

beforeEach(() => {
  vi.mocked(findChildIdentityOfAccount).mockReset();
  vi.mocked(assignSubjectProfile).mockReset();
  state.itemRows = [];
  state.txError = null;
  state.executed = 0;
});

describe('assignProfileToChild', () => {
  it('answers a non-uuid item id as not found without a transaction', async () => {
    expect(await assignProfileToChild({ ...input, itemId: 'item-1' })).toEqual({ ok: false, code: 'ITEM_NOT_FOUND' });
    expect(state.executed).toBe(0);
  });

  it("answers a profile that is not the guardian's as not found, after taking the profile lock", async () => {
    expect(await assignProfileToChild(input)).toEqual({ ok: false, code: 'ITEM_NOT_FOUND' });
    expect(state.executed).toBe(1);
  });

  it('refuses a retired profile', async () => {
    state.itemRows = [profile({ lifecycleStatus: 'retired' })];
    expect(await assignProfileToChild(input)).toEqual({ ok: false, code: 'ITEM_RETIRED' });
  });

  it("refuses a profile that is not a minor's", async () => {
    state.itemRows = [profile({ subjectBirthYear: null })];
    expect(await assignProfileToChild(input)).toEqual({ ok: false, code: 'NOT_A_MINOR_PROFILE' });
  });

  it('answers a child row not on the account, or with no sign-in contact, as not found', async () => {
    state.itemRows = [profile()];
    expect(await assignProfileToChild(input)).toEqual({ ok: false, code: 'IDENTITY_NOT_FOUND' });
    vi.mocked(findChildIdentityOfAccount).mockResolvedValueOnce({ ...child, subjectContactId: null });
    expect(await assignProfileToChild(input)).toEqual({ ok: false, code: 'IDENTITY_NOT_FOUND' });
    expect(assignSubjectProfile).not.toHaveBeenCalled();
  });

  it('assigns the profile to the child row and passes on the result', async () => {
    state.itemRows = [profile()];
    vi.mocked(findChildIdentityOfAccount).mockResolvedValue(child);
    vi.mocked(assignSubjectProfile).mockResolvedValueOnce({ ok: true });
    expect(await assignProfileToChild(input)).toEqual({ ok: true });
    expect(findChildIdentityOfAccount).toHaveBeenCalledWith('identity-1', 'guardian-1', expect.anything());
    expect(vi.mocked(assignSubjectProfile).mock.calls[0]?.[1]).toEqual({
      item: ref,
      identity: { id: 'identity-1', subjectContactId: 'contact-child' },
      actor: 'account:guardian-1',
    });

    vi.mocked(assignSubjectProfile).mockResolvedValueOnce({ ok: false, code: 'SUBJECT_CONTACT_MISMATCH' });
    expect(await assignProfileToChild(input)).toEqual({ ok: false, code: 'SUBJECT_CONTACT_MISMATCH' });
  });

  it('answers a concurrent assign that won the insert as already assigned', async () => {
    state.txError = new Error('insert failed', { cause: { code: '23505' } });
    expect(await assignProfileToChild(input)).toEqual({ ok: false, code: 'PROFILE_ALREADY_ASSIGNED' });
    state.txError = { code: '23505' };
    expect(await assignProfileToChild(input)).toEqual({ ok: false, code: 'PROFILE_ALREADY_ASSIGNED' });
  });

  it('rethrows any other error', async () => {
    state.txError = new Error('connection lost');
    await expect(assignProfileToChild(input)).rejects.toThrow('connection lost');
  });
});
