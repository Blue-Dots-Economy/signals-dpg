import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NetworkConfigDocument } from '@dpg/schemas';

const { setting } = vi.hoisted(() => ({ setting: { enabled: true } }));
vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    apiConfig: {
      ...actual.apiConfig,
      get minor_bulk_actions_enabled() {
        return setting.enabled;
      },
    },
  };
});

const getNetworkConfigById = vi.fn();
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: (...args: unknown[]) => getNetworkConfigById(...args),
}));

const getWardAge = vi.fn();
const getGuardianContactPlaintext = vi.fn();
const getGuardianNamePlaintext = vi.fn(async (_owner?: string) => 'Parent P');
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

vi.mock('@/notifications/resolve_owner', () => ({
  resolveProviderServiceName: vi.fn(async () => 'Acme'),
}));

const issueGuardianOtp = vi.fn();
const verifyGuardianOtp = vi.fn();
vi.mock('@/services/guardian_otp', () => ({
  issueGuardianOtp: (...args: unknown[]) => issueGuardianOtp(...args),
  verifyGuardianOtp: (...args: unknown[]) => verifyGuardianOtp(...args),
  assertVerifyAttemptAllowed: vi.fn(),
  GuardianOtpError: class extends Error {},
}));

import { guardianBulkActionGate, guardianGateFailure } from '@/services/guardian_action_gate';

const cfg = {
  id: 'purple_dot',
  domains: [
    { id: 'seeker', guardian_consent_required: true },
    { id: 'provider', guardian_consent_required: false },
  ],
} as unknown as NetworkConfigDocument;

const row = (index: number, ownerUserId = 'ward-1') => ({
  index,
  ownerUserId,
  network: 'purple_dot',
  sourceDomain: 'seeker',
  actionType: 'connect',
  sourceItemId: 'src',
  targetItemId: `tgt-${index}`,
});

beforeEach(() => {
  vi.clearAllMocks();
  setting.enabled = true;
  getNetworkConfigById.mockResolvedValue(cfg);
  getGuardianContactPlaintext.mockResolvedValue({ contact: '+919000000000', contactType: 'phone' });
  asMinorProfile();
  issueGuardianOtp.mockResolvedValue({ sentTo: '******0000' });
});

describe('guardianBulkActionGate with MINOR_BULK_ACTIONS_ENABLED=false (#917)', () => {
  it('blocks every gated row of a minor batch and sends no OTP', async () => {
    setting.enabled = false;
    const map = await guardianBulkActionGate({ items: [row(0), row(1), row(2)], stage: 'accept' });
    expect([0, 1, 2].map((i) => map.get(i))).toEqual([
      { status: 'minor_bulk_blocked' },
      { status: 'minor_bulk_blocked' },
      { status: 'minor_bulk_blocked' },
    ]);
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  it("ignores a minor's profile the caller does not own: no OTP, no bulk block", async () => {
    // The lookup only returns a subject for the profile's own owner, as the SQL does.
    readSubjectBirthYear.mockImplementation(async (ref: { created_by?: string }) =>
      (ref.created_by ?? 'guardian-x') === 'guardian-x' ? new Date().getUTCFullYear() - 12 : null,
    );
    getWardAge.mockResolvedValue(40);
    for (const enabled of [false, true]) {
      setting.enabled = enabled;
      const map = await guardianBulkActionGate({ items: [row(0, 'adult-1'), row(1, 'adult-1')] });
      expect(map.size).toBe(0);
    }
    expect(readSubjectBirthYear).toHaveBeenCalledWith(expect.objectContaining({ created_by: 'adult-1' }));
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  it('blocks a batch even when it carries a guardian OTP', async () => {
    setting.enabled = false;
    const map = await guardianBulkActionGate({ items: [row(0), row(1)], otp: '123456' });
    expect(map.get(0)).toEqual({ status: 'minor_bulk_blocked' });
    expect(verifyGuardianOtp).not.toHaveBeenCalled();
  });

  it("blocks a batch even when a child session's write was approved", async () => {
    setting.enabled = false;
    const map = await guardianBulkActionGate({ items: [row(0), row(1)], guardianApproved: true });
    expect(map.get(0)).toEqual({ status: 'minor_bulk_blocked' });
    expect(map.get(1)).toEqual({ status: 'minor_bulk_blocked' });
  });

  it('leaves a lone gated row to the per-action gate', async () => {
    for (const enabled of [false, true]) {
      setting.enabled = enabled;
      const map = await guardianBulkActionGate({ items: [row(0)] });
      expect(map.size).toBe(0);
    }
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  it('keeps the one-OTP batch when the guardian is on email', async () => {
    setting.enabled = false;
    getGuardianContactPlaintext.mockResolvedValue({ contact: 'g@x.co', contactType: 'email' });
    const map = await guardianBulkActionGate({ items: [row(0), row(1)] });
    expect(map.get(0)).toEqual({ status: 'challenge_issued', sentTo: '******0000' });
    expect(issueGuardianOtp).toHaveBeenCalledTimes(1);
  });

  it('blocks the batch when the owner contact lookup fails', async () => {
    setting.enabled = false;
    getGuardianContactPlaintext.mockRejectedValue(new Error('db down'));
    const map = await guardianBulkActionGate({ items: [row(0), row(1)] });
    expect(map.get(0)).toEqual({ status: 'minor_bulk_blocked' });
    expect(map.get(1)).toEqual({ status: 'minor_bulk_blocked' });
    expect(issueGuardianOtp).not.toHaveBeenCalled();
  });

  it("blocks an adult owner's batch from a minor's profile when the owner signs in by phone", async () => {
    setting.enabled = false;
    getWardAge.mockResolvedValue(40);
    readSubjectBirthYear.mockResolvedValue(new Date().getUTCFullYear() - 12);
    const map = await guardianBulkActionGate({ items: [row(0), row(1)] });
    expect(map.get(0)).toEqual({ status: 'minor_bulk_blocked' });
  });

  it('leaves adults alone', async () => {
    setting.enabled = false;
    getWardAge.mockResolvedValue(30);
    readSubjectBirthYear.mockResolvedValue(null);
    const map = await guardianBulkActionGate({ items: [row(0), row(1)] });
    expect(map.size).toBe(0);
  });

  it('keeps the one-OTP batch when the setting is on', async () => {
    const map = await guardianBulkActionGate({ items: [row(0), row(1)] });
    expect(map.get(0)).toEqual({ status: 'challenge_issued', sentTo: '******0000' });
    expect(issueGuardianOtp).toHaveBeenCalledTimes(1);
  });
});

describe('guardianGateFailure', () => {
  it('maps minor_bulk_blocked to MINOR_BULK_ACTION_BLOCKED', () => {
    const failure = guardianGateFailure({ status: 'minor_bulk_blocked' });
    expect(failure?.errorCode).toBe('MINOR_BULK_ACTION_BLOCKED');
  });
});
