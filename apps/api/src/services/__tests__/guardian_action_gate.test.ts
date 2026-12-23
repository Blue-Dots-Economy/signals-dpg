import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NetworkConfigDocument } from '@dpg/schemas';

const getNetworkConfigById = vi.fn();
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: (...args: unknown[]) => getNetworkConfigById(...args),
}));

const getWardAge = vi.fn();
const getGuardianContactPlaintext = vi.fn();
const getGuardianNamePlaintext = vi.fn();
const readSubjectBirthYear = vi.fn();
// The owner's age, OTP contact and the source profile's subject (#1095).
const ownerCreatedBy = vi.fn((_owner: string): string => 'account:self');
vi.mock('@/services/guardian_eligibility', async () => {
  const actual = await vi.importActual<typeof import('@/services/guardian_eligibility')>('@/services/guardian_eligibility');
  return {
    ...actual,
    readOwnerGuardianStatus: async (owner: string) => {
      const age = (await getWardAge(owner)) as number | null;
      return { age, eligibleGuardian: actual.isEligibleGuardian({ age, createdBy: ownerCreatedBy(owner), hasAdultDeclaration: false }) };
    },
  };
});
// The source is a minor's profile held by an adult guardian.
const asMinorProfile = () => {
  getWardAge.mockResolvedValue(40);
  readSubjectBirthYear.mockResolvedValue(new Date().getUTCFullYear() - 11);
};
vi.mock('@/services/owner_contact', () => ({
  getOwnerOtpContact: async (owner: string) => {
    const contact = await getGuardianContactPlaintext(owner);
    if (!contact) return null;
    return { ...contact, name: (await getGuardianNamePlaintext(owner)) ?? null };
  },
}));
vi.mock('@/services/minor_profile', async () => {
  const actual = await vi.importActual<typeof import('@/services/minor_profile')>('@/services/minor_profile');
  return {
    isMinorProfile: actual.isMinorProfile,
    readSubjectBirthYear: (...args: unknown[]) => readSubjectBirthYear(...args),
  };
});

const resolveProviderServiceName = vi.fn();
vi.mock('@/notifications/resolve_owner', () => ({
  resolveProviderServiceName: (...args: unknown[]) => resolveProviderServiceName(...args),
}));

// Codes the primitive raises; mirrors the real class shape so `instanceof`
// checks in the gate work against this mocked module. Defined via
// `vi.hoisted` so it exists before the hoisted `vi.mock` factory runs.
const { GuardianOtpError } = vi.hoisted(() => {
  class GuardianOtpError extends Error {
    constructor(public code: 'RATE_LIMITED' | 'NO_OTP_PROVIDER' | 'VERIFY_THROTTLED') {
      super(code);
      this.name = 'GuardianOtpError';
    }
  }
  return { GuardianOtpError };
});

const issueGuardianOtp = vi.fn();
const verifyGuardianOtp = vi.fn();
const assertVerifyAttemptAllowed = vi.fn();
vi.mock('@/services/guardian_otp', () => ({
  issueGuardianOtp: (...args: unknown[]) => issueGuardianOtp(...args),
  verifyGuardianOtp: (...args: unknown[]) => verifyGuardianOtp(...args),
  assertVerifyAttemptAllowed: (...args: unknown[]) => assertVerifyAttemptAllowed(...args),
  GuardianOtpError,
}));

import { guardianActionGate, guardianBulkActionGate, guardianGateFailure } from '@/services/guardian_action_gate';

const gatedCfg = {
  id: 'blue_dot',
  domains: [
    { id: 'seeker', guardian_consent_required: true },
    { id: 'provider', guardian_consent_required: false },
  ],
} as unknown as NetworkConfigDocument;

const baseInput = {
  ownerUserId: 'ward-1',
  network: 'blue_dot',
  sourceDomain: 'seeker',
  actionType: 'apply',
  sourceItemId: 'item-src',
  targetItemId: 'item-tgt',
  channel: 'self' as const,
};

const EXPECTED_SCOPE = 'guardian_action:ward-1:apply:item-src:item-tgt';

beforeEach(() => {
  vi.clearAllMocks();
  getNetworkConfigById.mockResolvedValue(gatedCfg);
  getGuardianNamePlaintext.mockResolvedValue('Parent P');
  readSubjectBirthYear.mockResolvedValue(null);
  ownerCreatedBy.mockReturnValue('account:self');
  resolveProviderServiceName.mockResolvedValue('Acme Services');
});

describe("guardianActionGate — a minor's profile owned by the guardian (#1095)", () => {
  const childYear = new Date().getUTCFullYear() - 12;

  beforeEach(() => {
    getWardAge.mockResolvedValue(40);
    readSubjectBirthYear.mockResolvedValue(childYear);
  });

  it("reads the subject from the source profile and sends the OTP to the owner's own contact", async () => {
    getGuardianContactPlaintext.mockResolvedValue({ contact: '+919800000001', contactType: 'phone' });
    issueGuardianOtp.mockResolvedValue({ sentTo: '******0001' });

    const result = await guardianActionGate(baseInput);

    expect(readSubjectBirthYear).toHaveBeenCalledWith({ network: 'blue_dot', item_domain: 'seeker', item_id: 'item-src', created_by: 'ward-1' });
    expect(getGuardianContactPlaintext).toHaveBeenCalledWith('ward-1');
    expect(issueGuardianOtp).toHaveBeenCalledWith(
      expect.objectContaining({ scope: EXPECTED_SCOPE, contact: '+919800000001', contactType: 'phone' }),
    );
    expect(result).toEqual({ status: 'challenge_issued', sentTo: '******0001' });
  });

  it('blocks the external channel even though the owner is an adult', async () => {
    const result = await guardianActionGate({ ...baseInput, channel: 'external' });
    expect(result).toEqual({ status: 'external_minor_blocked', reason: 'minor' });
  });

  it('sends the OTP to a guardian account the backfill created without an age', async () => {
    getWardAge.mockResolvedValue(null);
    ownerCreatedBy.mockReturnValue('service:backfill-1095');
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@example.com', contactType: 'email' });
    issueGuardianOtp.mockResolvedValue({ sentTo: 'g***@example.com' });

    const result = await guardianActionGate(baseInput);
    expect(result).toEqual({ status: 'challenge_issued', sentTo: 'g***@example.com' });
  });

  it('refuses an owner with no stored age who was not created by the backfill (no OTP)', async () => {
    getWardAge.mockResolvedValue(null);
    ownerCreatedBy.mockReturnValue('account:self');

    const result = await guardianActionGate(baseInput);
    expect(result).toEqual({ status: 'guardian_not_eligible' });
    expect(issueGuardianOtp).not.toHaveBeenCalled();
    expect(guardianGateFailure(result)?.errorCode).toBe('GUARDIAN_MUST_BE_ADULT');
  });

  it("refuses a minor owner's own profile (a ward not yet moved): no OTP", async () => {
    getWardAge.mockResolvedValue(14);
    readSubjectBirthYear.mockResolvedValue(null);

    const result = await guardianActionGate(baseInput);
    expect(result).toEqual({ status: 'guardian_not_eligible' });
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  it('bulk: an owner who is not a known adult gets GUARDIAN_MUST_BE_ADULT per item and no OTP', async () => {
    getWardAge.mockResolvedValue(14);
    readSubjectBirthYear.mockResolvedValue(null);

    const map = await guardianBulkActionGate({
      items: [
        { index: 0, ownerUserId: 'ward-1', network: 'blue_dot', sourceDomain: 'seeker', actionType: 'apply', sourceItemId: 'a', targetItemId: 'b' },
        { index: 1, ownerUserId: 'ward-1', network: 'blue_dot', sourceDomain: 'seeker', actionType: 'apply', sourceItemId: 'a', targetItemId: 'c' },
      ],
    });
    expect(map.get(0)).toEqual({ status: 'guardian_not_eligible' });
    expect(map.get(1)).toEqual({ status: 'guardian_not_eligible' });
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  it("is not gated once the subject is an adult and the owner is too", async () => {
    readSubjectBirthYear.mockResolvedValue(childYear - 20);
    const result = await guardianActionGate(baseInput);
    expect(result).toEqual({ status: 'not_required' });
  });

  it('no_provider when the owner has no verified contact', async () => {
    getGuardianContactPlaintext.mockResolvedValue(null);
    const result = await guardianActionGate(baseInput);
    expect(result).toEqual({ status: 'no_provider' });
  });
});

describe('guardianActionGate', () => {
  it('returns not_required when the source domain is ungated', async () => {
    const result = await guardianActionGate({ ...baseInput, sourceDomain: 'provider' });
    expect(result).toEqual({ status: 'not_required' });
    expect(getWardAge).not.toHaveBeenCalled();
  });

  it('returns not_required when gated but the ward is an adult', async () => {
    getWardAge.mockResolvedValue(null);
    const result = await guardianActionGate(baseInput);
    expect(result).toEqual({ status: 'not_required' });
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  it('returns not_required when gated but the ward is an adult (age says so)', async () => {
    getWardAge.mockResolvedValue(36);
    const result = await guardianActionGate(baseInput);
    expect(result).toEqual({ status: 'not_required' });
  });

  it('an approved write does not trigger the action gate\'s own OTP', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: '+911234', contactType: 'phone' });

    expect(await guardianActionGate({ ...baseInput, guardianApproved: true })).toEqual({ status: 'verified' });
    const map = await guardianBulkActionGate({
      items: [
        { index: 0, ...baseInput, sourceItemId: 'a', targetItemId: 'b' },
        { index: 1, ...baseInput, sourceItemId: 'a', targetItemId: 'c' },
      ],
      guardianApproved: true,
    });
    expect(map.get(0)).toEqual({ status: 'verified' });
    expect(map.get(1)).toEqual({ status: 'verified' });
    expect(issueGuardianOtp).not.toHaveBeenCalled();
    expect(verifyGuardianOtp).not.toHaveBeenCalled();
  });

  it('an approval does not lift the external-channel block', async () => {
    asMinorProfile();

    const result = await guardianActionGate({ ...baseInput, channel: 'external', guardianApproved: true });

    expect(result).toEqual({ status: 'external_minor_blocked', reason: 'minor' });
  });

  it('issues an OTP and returns challenge_issued for a gated minor with no otp supplied', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: '+911234', contactType: 'phone' });
    issueGuardianOtp.mockResolvedValue({ sentTo: '******7347' });

    const result = await guardianActionGate(baseInput);

    expect(result).toEqual({ status: 'challenge_issued', sentTo: '******7347' });
    expect(issueGuardianOtp).toHaveBeenCalledWith({
      scope: EXPECTED_SCOPE,
      contact: '+911234',
      contactType: 'phone',
      scenario: { kind: 'action', actionType: 'apply', stage: 'initiate' },
      variables: { parentName: 'Parent P', providerOrgName: 'Acme Services' },
    });
  });

  it('forwards the caller\'s request logger to the OTP send (single and bulk)', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@x.co', contactType: 'email' });
    resolveProviderServiceName.mockResolvedValue('Acme');
    issueGuardianOtp.mockResolvedValue({ sentTo: 'g***@x.co' });
    const log = { error: vi.fn() };

    await guardianActionGate({ ...baseInput, log });
    await guardianBulkActionGate({
      items: [
        { index: 0, ownerUserId: 'ward-1', network: 'blue_dot', sourceDomain: 'seeker', actionType: 'apply', sourceItemId: 'src', targetItemId: 'tgt-a' },
        { index: 1, ownerUserId: 'ward-1', network: 'blue_dot', sourceDomain: 'seeker', actionType: 'apply', sourceItemId: 'src', targetItemId: 'tgt-b' },
      ],
      log,
    });

    expect(issueGuardianOtp).toHaveBeenCalledTimes(2);
    expect(issueGuardianOtp.mock.calls[0][0].log).toBe(log);
    expect(issueGuardianOtp.mock.calls[1][0].log).toBe(log);
  });

  it('passes the network.json action type + stage through as the scenario', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@x.co', contactType: 'email' });
    issueGuardianOtp.mockResolvedValue({ sentTo: '******7347' });

    await guardianActionGate({ ...baseInput, actionType: 'connect', stage: 'accept' });

    expect(issueGuardianOtp).toHaveBeenCalledWith(
      expect.objectContaining({ scenario: { kind: 'action', actionType: 'connect', stage: 'accept' } }),
    );
  });

  it('returns verified when the supplied otp checks out (OTP scoped to the action)', async () => {
    asMinorProfile();
    assertVerifyAttemptAllowed.mockResolvedValue(undefined);
    verifyGuardianOtp.mockResolvedValue(true);

    const result = await guardianActionGate({ ...baseInput, otp: '123456' });

    expect(result).toEqual({ status: 'verified' });
    expect(verifyGuardianOtp).toHaveBeenCalledWith({ scope: EXPECTED_SCOPE, otp: '123456' });
  });

  it('returns invalid_otp when the supplied otp is wrong', async () => {
    asMinorProfile();
    assertVerifyAttemptAllowed.mockResolvedValue(undefined);
    verifyGuardianOtp.mockResolvedValue(false);

    const result = await guardianActionGate({ ...baseInput, otp: '000000' });

    expect(result).toEqual({ status: 'invalid_otp' });
  });

  it('returns throttled when verify attempts are exhausted', async () => {
    asMinorProfile();
    assertVerifyAttemptAllowed.mockRejectedValue(new GuardianOtpError('VERIFY_THROTTLED'));

    const result = await guardianActionGate({ ...baseInput, otp: '123456' });

    expect(result).toEqual({ status: 'throttled' });
    expect(verifyGuardianOtp).not.toHaveBeenCalled();
  });

  it('returns rate_limited when issuing throws RATE_LIMITED', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: '+911234', contactType: 'phone' });
    issueGuardianOtp.mockRejectedValue(new GuardianOtpError('RATE_LIMITED'));

    const result = await guardianActionGate(baseInput);

    expect(result).toEqual({ status: 'rate_limited' });
  });

  it('returns no_provider when issuing throws NO_OTP_PROVIDER', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: '+911234', contactType: 'phone' });
    issueGuardianOtp.mockRejectedValue(new GuardianOtpError('NO_OTP_PROVIDER'));

    const result = await guardianActionGate(baseInput);

    expect(result).toEqual({ status: 'no_provider' });
  });

  it('returns no_provider when the guardian has no contact on file', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue(null);

    const result = await guardianActionGate(baseInput);

    expect(result).toEqual({ status: 'no_provider' });
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  // External / on-behalf channel (#395): no guardian-OTP path over
  // voice/aggregator — a minor / age-unknown ward is blocked, an adult
  // proceeds unchanged, and an ungated domain short-circuits before age.
  describe('external channel', () => {
    const externalInput = { ...baseInput, channel: 'external' as const };

    it('blocks a gated minor with reason "minor"', async () => {
      asMinorProfile();

      const result = await guardianActionGate(externalInput);

      expect(result).toEqual({ status: 'external_minor_blocked', reason: 'minor' });
      expect(issueGuardianOtp).not.toHaveBeenCalled();
    });

    it('blocks a gated age-unknown ward with reason "age_unknown" (fail-closed)', async () => {
      getWardAge.mockResolvedValue(null);

      const result = await guardianActionGate(externalInput);

      expect(result).toEqual({ status: 'external_minor_blocked', reason: 'age_unknown' });
      expect(issueGuardianOtp).not.toHaveBeenCalled();
    });

    it('external minor block unchanged with MINOR_SESSIONS_ENABLED, approved or not', async () => {
      const { apiConfig } = await import('@/config');
      const before = apiConfig.minor_sessions_enabled;
      apiConfig.minor_sessions_enabled = true;
      try {
        asMinorProfile();
        expect(await guardianActionGate(externalInput)).toEqual({ status: 'external_minor_blocked', reason: 'minor' });
        expect(await guardianActionGate({ ...externalInput, guardianApproved: true })).toEqual({
          status: 'external_minor_blocked',
          reason: 'minor',
        });
        expect(issueGuardianOtp).not.toHaveBeenCalled();
      } finally {
        apiConfig.minor_sessions_enabled = before;
      }
    });

    it('lets a gated adult proceed (not_required)', async () => {
      getWardAge.mockResolvedValue(36);

      const result = await guardianActionGate(externalInput);

      expect(result).toEqual({ status: 'not_required' });
    });

    it('short-circuits to not_required on an ungated domain before checking age', async () => {
      const result = await guardianActionGate({ ...externalInput, sourceDomain: 'provider' });

      expect(result).toEqual({ status: 'not_required' });
      expect(getWardAge).not.toHaveBeenCalled();
    });
  });
});

describe('guardianGateFailure', () => {
  it('maps external_minor_blocked to MINOR_ACTION_CHANNEL_BLOCKED without leaking the reason', () => {
    const failure = guardianGateFailure({ status: 'external_minor_blocked', reason: 'age_unknown' });

    expect(failure).not.toBeNull();
    expect(failure!.errorCode).toBe('MINOR_ACTION_CHANNEL_BLOCKED');
    // The reason value never reaches the client-facing message.
    expect(failure!.message).not.toContain('age_unknown');
    expect(failure!.message).toBe(
      "This participant is a minor; actions for minors must be completed in the app and can't be performed via this channel.",
    );
  });

  it('returns null for not_required and verified', () => {
    expect(guardianGateFailure({ status: 'not_required' })).toBeNull();
    expect(guardianGateFailure({ status: 'verified' })).toBeNull();
  });
});

describe('guardianBulkActionGate (#393)', () => {
  const bulkItems = [
    { index: 0, ownerUserId: 'ward-1', network: 'blue_dot', sourceDomain: 'seeker', actionType: 'apply', sourceItemId: 'src', targetItemId: 'tgt-a' },
    { index: 1, ownerUserId: 'ward-1', network: 'blue_dot', sourceDomain: 'seeker', actionType: 'apply', sourceItemId: 'src', targetItemId: 'tgt-b' },
  ];

  it('issues ONE OTP listing every provider and challenges all gated items', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@x.co', contactType: 'email' });
    resolveProviderServiceName.mockImplementation((id: string) =>
      Promise.resolve(id === 'tgt-a' ? 'Acme' : 'Globex'),
    );
    issueGuardianOtp.mockResolvedValue({ sentTo: '******7347' });

    const map = await guardianBulkActionGate({ items: bulkItems });

    expect(issueGuardianOtp).toHaveBeenCalledTimes(1);
    const call = issueGuardianOtp.mock.calls[0][0];
    expect(call.scenario).toMatchObject({
      kind: 'action_bulk',
      actionType: 'apply',
      stage: 'initiate',
      providerOrgNames: ['Acme', 'Globex'],
      jobs: true,
    });
    expect(map.get(0)).toEqual({ status: 'challenge_issued', sentTo: '******7347' });
    expect(map.get(1)).toEqual({ status: 'challenge_issued', sentTo: '******7347' });
  });

  it('verifies the single OTP once and marks every gated item verified', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@x.co', contactType: 'email' });
    assertVerifyAttemptAllowed.mockResolvedValue(undefined);
    verifyGuardianOtp.mockResolvedValue(true);

    const map = await guardianBulkActionGate({ items: bulkItems, otp: '000000' });

    expect(verifyGuardianOtp).toHaveBeenCalledTimes(1);
    expect(map.get(0)).toMatchObject({ status: 'verified' });
    expect(map.get(1)).toMatchObject({ status: 'verified' });
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  it('returns invalid_otp for every gated item when the OTP is wrong', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@x.co', contactType: 'email' });
    assertVerifyAttemptAllowed.mockResolvedValue(undefined);
    verifyGuardianOtp.mockResolvedValue(false);

    const map = await guardianBulkActionGate({ items: bulkItems, otp: 'wrong' });

    expect(map.get(0)).toEqual({ status: 'invalid_otp' });
    expect(map.get(1)).toEqual({ status: 'invalid_otp' });
  });

  it('passes stage:"accept" through to the OTP scenario for a bulk accept (#393 receiver side)', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@x.co', contactType: 'email' });
    resolveProviderServiceName.mockResolvedValue('Acme');
    issueGuardianOtp.mockResolvedValue({ sentTo: '******7347' });

    await guardianBulkActionGate({ items: bulkItems, stage: 'accept' });

    expect(issueGuardianOtp).toHaveBeenCalledTimes(1);
    expect(issueGuardianOtp.mock.calls[0][0].scenario).toMatchObject({
      kind: 'action_bulk',
      stage: 'accept',
    });
  });

  it('excludes ungated / adult items from the result map', async () => {
    asMinorProfile();
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@x.co', contactType: 'email' });
    resolveProviderServiceName.mockResolvedValue('Acme');
    issueGuardianOtp.mockResolvedValue({ sentTo: '******7347' });

    const map = await guardianBulkActionGate({
      items: [
        bulkItems[0],
        bulkItems[1],
        // Ungated source domain → not gated → absent from the map.
        { index: 2, ownerUserId: 'ward-1', network: 'blue_dot', sourceDomain: 'provider', actionType: 'connect', sourceItemId: 'src2', targetItemId: 'tgt-c' },
      ],
    });

    expect(map.has(0)).toBe(true);
    expect(map.has(2)).toBe(false);
  });
});
