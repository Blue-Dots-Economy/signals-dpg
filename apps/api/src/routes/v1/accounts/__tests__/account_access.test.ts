import { describe, expect, it, vi } from 'vitest';

vi.mock('@/routes/v1/admin/_participant_items', () => ({ holdsAnyProfileOf: vi.fn(async () => false) }));
vi.mock('@/services/consent_version', () => ({ resolveConsentVersion: vi.fn(async () => 2) }));
vi.mock('@/network_configs', () => ({ getNetworkConfigById: vi.fn(async () => ({})) }));
vi.mock('@/services/minor', () => ({
  isMinor: (age: number) => age < 18,
  guardianConsentRequired: vi.fn(() => true),
}));

const {
  canSeeAccount,
  checkAgeGates,
  checkConsents,
  consentsToCompliance,
  custodianScope,
  etagFor,
  isOnboardingOrg,
  parseIfMatch,
  requireOrgCaller,
} = await import('../_account_access');
const { holdsAnyProfileOf } = await import('@/routes/v1/admin/_participant_items');

const aggregator = { kind: 'org', org_id: 'org-a', org_type: 'aggregator', via: 'forwarded' } as const;
const networkService = { kind: 'org', org_id: 'org-ns', org_type: 'network_service', via: 'service' } as const;
const narrowedNs = { kind: 'org', org_id: 'org-ns', org_type: 'network_service', via: 'narrowed' } as const;
const account = (over: Record<string, unknown> = {}) =>
  ({ id: 'acc-1', accountType: 'participant', onboardedByOrgId: 'org-a', version: 3, ...over }) as never;
const log = { warn: vi.fn() } as never;

describe('requireOrgCaller', () => {
  it('passes an org caller, refuses an owner with 403 and no caller with 400', () => {
    expect(requireOrgCaller(aggregator)).toBe(aggregator);
    expect(requireOrgCaller({ kind: 'owner', account_id: 'x' })).toMatchObject({ status: 403, error: 'ORG_CALLER_REQUIRED' });
    expect(requireOrgCaller({ kind: 'none' })).toMatchObject({ status: 400, error: 'MISSING_ACTING_ORG' });
  });
});

describe('org scope', () => {
  it('gives the network-wide scope only to a network_service org on its own service token', () => {
    expect(custodianScope(networkService)).toBeUndefined();
    expect(custodianScope(narrowedNs)).toBe('org-ns');
    expect(custodianScope(aggregator)).toBe('org-a');
  });

  it('treats the onboarding org, or a network-wide caller, as the account owner org', () => {
    expect(isOnboardingOrg(aggregator, account())).toBe(true);
    expect(isOnboardingOrg(aggregator, account({ onboardedByOrgId: 'org-b' }))).toBe(false);
    expect(isOnboardingOrg(networkService, account({ onboardedByOrgId: 'org-b' }))).toBe(true);
  });
});

describe('canSeeAccount', () => {
  it('lets the owner see only their own participant account', async () => {
    expect(await canSeeAccount({ kind: 'owner', account_id: 'acc-1' }, account())).toBe(true);
    expect(await canSeeAccount({ kind: 'owner', account_id: 'acc-2' }, account())).toBe(false);
    expect(await canSeeAccount({ kind: 'owner', account_id: 'acc-1' }, account({ accountType: 'service' }))).toBe(false);
  });

  it('lets an org see an account it onboarded or holds a profile of', async () => {
    const other = account({ onboardedByOrgId: 'org-b' });
    expect(await canSeeAccount(aggregator, other)).toBe(false);
    vi.mocked(holdsAnyProfileOf).mockResolvedValueOnce(true);
    expect(await canSeeAccount(aggregator, other)).toBe(true);
  });
});

describe('parseIfMatch / etagFor', () => {
  it('round-trips the account version', () => {
    expect(etagFor(3)).toBe('"3"');
    expect(parseIfMatch('"3"')).toEqual({ kind: 'version', version: 3 });
    expect(parseIfMatch('W/"3"')).toEqual({ kind: 'version', version: 3 });
  });

  it('is missing without a value and matches nothing for a malformed one', () => {
    expect(parseIfMatch(undefined)).toEqual({ kind: 'missing' });
    expect(parseIfMatch('  ')).toEqual({ kind: 'missing' });
    expect(parseIfMatch('*')).toEqual({ kind: 'version', version: null });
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
