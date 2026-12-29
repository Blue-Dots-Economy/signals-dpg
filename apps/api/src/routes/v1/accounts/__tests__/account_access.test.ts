import { describe, expect, it, vi } from 'vitest';

vi.mock('@/services/accounts/account_summary', () => ({ readHeldItems: vi.fn(async () => []) }));
vi.mock('@/services/authz/caller', () => ({ assertCustody: vi.fn(async () => 'ok') }));
vi.mock('@/services/consent_version', () => ({ resolveConsentVersion: vi.fn(async () => 2) }));
vi.mock('@/network_configs', () => ({ getNetworkConfigById: vi.fn(async () => ({})) }));
vi.mock('@/services/minor', () => ({
  isMinor: (age: number) => age < 18,
  guardianConsentRequired: vi.fn(() => true),
}));

const {
  accountAccess,
  checkAgeGates,
  checkConsents,
  consentsToCompliance,
  custodyFilter,
  etagFor,
  isOnboardingOrg,
  parseIfMatch,
  requireOrgCaller,
} = await import('../_account_access');
const { readHeldItems } = await import('@/services/accounts/account_summary');
const { assertCustody } = await import('@/services/authz/caller');

const aggregator = { kind: 'org', org_id: 'org-a', org_type: 'aggregator', via: 'forwarded', scope: { kind: 'coordinator', coordinator_id: '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8c01' } } as const;
const owner = { ...aggregator, scope: { kind: 'org' } } as const;
const networkService = { kind: 'org', org_id: 'org-ns', org_type: 'network_service', via: 'service', scope: { kind: 'missing' } } as const;
const narrowedNs = { kind: 'org', org_id: 'org-ns', org_type: 'network_service', via: 'narrowed', scope: { kind: 'missing' } } as const;
const account = (over: Record<string, unknown> = {}) =>
  ({ id: 'acc-1', accountType: 'participant', onboardedByOrgId: 'org-a', onboardedByCoordinatorId: '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8c01', version: 3, ...over }) as never;
const log = { warn: vi.fn() } as never;

describe('requireOrgCaller', () => {
  it('passes an org caller, refuses an owner with 403 and no caller with 400', () => {
    expect(requireOrgCaller(aggregator)).toBe(aggregator);
    expect(requireOrgCaller({ kind: 'owner', account_id: 'x' })).toMatchObject({ status: 403, error: 'ORG_CALLER_REQUIRED' });
    expect(requireOrgCaller({ kind: 'none' })).toMatchObject({ status: 400, error: 'MISSING_ACTING_ORG' });
  });
});

describe('onboarding org', () => {
  it('treats the onboarding org, or a network-wide caller, as the account owner org', () => {
    expect(isOnboardingOrg(aggregator, account())).toBe(true);
    expect(isOnboardingOrg(aggregator, account({ onboardedByOrgId: 'org-b' }))).toBe(false);
    const colleagues = account({ onboardedByCoordinatorId: '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8c02' });
    expect(isOnboardingOrg(aggregator, colleagues)).toBe(false);
    expect(isOnboardingOrg(owner, colleagues)).toBe(true);
    expect(isOnboardingOrg({ ...aggregator, scope: { kind: 'missing' } }, account())).toBe(false);
    expect(isOnboardingOrg(networkService, account({ onboardedByOrgId: 'org-b' }))).toBe(true);
    expect(isOnboardingOrg(narrowedNs, account({ onboardedByOrgId: 'org-b' }))).toBe(false);
  });
});

describe('custodyFilter', () => {
  it('asks the access layer once per custodian within one request', async () => {
    vi.mocked(assertCustody).mockClear();
    const filter = custodyFilter(aggregator, log);
    const first = { custodian_org_id: 'org-x', custodian_coordinator_id: 'c-1' };
    expect(await filter(first)).toBe('ok');
    expect(await filter({ ...first })).toBe('ok');
    await filter({ ...first, custodian_coordinator_id: 'c-2' });
    await filter({ custodian_org_id: null, custodian_coordinator_id: null });
    expect(assertCustody).toHaveBeenCalledTimes(3);
    expect(assertCustody).toHaveBeenCalledWith(aggregator, { ...first, created_by: '' }, log);
  });
});

describe('accountAccess', () => {
  it('lets the owner see only their own participant account, with minor profiles', async () => {
    const self = accountAccess({ kind: 'owner', account_id: 'acc-1' }, log);
    expect(self.scope).toEqual({ includeMinorProfiles: true });
    expect(await self.canSee(account())).toBe(true);
    expect(await self.canSee(account({ accountType: 'service' }))).toBe(false);
    expect(await accountAccess({ kind: 'owner', account_id: 'acc-2' }, log).canSee(account())).toBe(false);
  });

  it('lets an org see an account it onboarded or holds a reachable profile of', async () => {
    const access = accountAccess(aggregator, log);
    expect(access.scope.includeMinorProfiles).toBe(false);
    expect(access.scope.custody).toBeTypeOf('function');
    expect(await access.canSee(account())).toBe(true);
    const other = account({ onboardedByOrgId: 'org-b' });
    expect(await access.canSee(other)).toBe(false);
    vi.mocked(readHeldItems).mockResolvedValueOnce([{} as never]);
    expect(await access.canSee(other)).toBe(true);
    vi.mocked(readHeldItems).mockResolvedValueOnce('unavailable');
    expect(await access.canSee(other)).toBe('unavailable');
  });
});

describe('parseIfMatch / etagFor', () => {
  it('round-trips the account version', () => {
    expect(etagFor(3)).toBe('"3"');
    expect(parseIfMatch('"3"')).toEqual({ kind: 'version', version: 3 });
  });

  it('compares strongly: a weak tag matches nothing, * matches any account', () => {
    expect(parseIfMatch('W/"3"')).toEqual({ kind: 'version', version: null });
    expect(parseIfMatch('*')).toEqual({ kind: 'any' });
  });

  it('is missing without a value and matches nothing for a malformed one', () => {
    expect(parseIfMatch(undefined)).toEqual({ kind: 'missing' });
    expect(parseIfMatch('  ')).toEqual({ kind: 'missing' });
    expect(parseIfMatch('"1", "2"')).toEqual({ kind: 'version', version: null });
    expect(parseIfMatch(['"1"', '"2"'])).toEqual({ kind: 'version', version: null });
  });
});

describe('consents', () => {
  it('maps consent types onto the ledger keys', () => {
    expect(
      consentsToCompliance([
        { type: 'platform_terms', version: 1 },
        { type: 'privacy', version: 1 },
      ]),
    ).toEqual([
      { key: 'user_terms', value: true },
      { key: 'user_privacy', value: true },
    ]);
    expect(consentsToCompliance(undefined)).toEqual([]);
  });

  it('needs terms and privacy together at the current version', async () => {
    expect(await checkConsents(undefined, 'blue_dot')).toBeNull();
    expect(await checkConsents([{ type: 'privacy', version: 2 }], 'blue_dot')).toMatchObject({
      error: 'USER_LEVEL_INCOMPLETE',
    });
    expect(
      await checkConsents(
        [
          { type: 'privacy', version: 2 },
          { type: 'privacy', version: 2 },
        ],
        'blue_dot',
      ),
    ).toMatchObject({ error: 'USER_LEVEL_INCOMPLETE' });
    expect(
      await checkConsents(
        [
          { type: 'platform_terms', version: 1 },
          { type: 'privacy', version: 2 },
        ],
        'blue_dot',
      ),
    ).toMatchObject({ status: 422, error: 'CONSENT_VERSION_MISMATCH' });
    expect(
      await checkConsents(
        [
          { type: 'platform_terms', version: 2 },
          { type: 'privacy', version: 2 },
        ],
        'blue_dot',
      ),
    ).toBeNull();
  });
});

describe('checkAgeGates', () => {
  const gate = (effectiveAge: number | null, withConsent: boolean) =>
    checkAgeGates({ effectiveAge, withConsent, network: 'blue_dot', domain: 'seeker', log });

  it('refuses a minor with 422 U18_NOT_ALLOWED', async () => {
    expect(await gate(15, false)).toMatchObject({ status: 422, error: 'U18_NOT_ALLOWED' });
  });

  it('needs an age with consent on a guardian-gated domain', async () => {
    expect(await gate(null, true)).toMatchObject({ status: 422, error: 'AGE_REQUIRED' });
    expect(await gate(30, true)).toBeNull();
    expect(await gate(null, false)).toBeNull();
  });
});
