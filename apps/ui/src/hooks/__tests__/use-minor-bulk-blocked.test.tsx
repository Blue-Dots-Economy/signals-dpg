import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { DotNetworkSchema } from '@/engine/types';

const authConfig = vi.hoisted(() => ({ value: { minorBulkActionsEnabled: false } as { minorBulkActionsEnabled?: boolean } }));
vi.mock('@/hooks/use-auth-config', () => ({
  useAuthConfig: () => ({ config: authConfig.value, isLoading: false, isKeycloakLogin: true }),
}));

const authUser = vi.hoisted(() => ({
  value: { phoneNumber: '+919000000000', phoneNumberVerified: true } as {
    phoneNumber: string | null;
    phoneNumberVerified: boolean;
  } | null,
}));
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ user: authUser.value }) }));

import { useMinorBulkBlocked } from '@/hooks/use-minor-bulk-blocked';

const network = {
  id: 'purple_dot',
  domains: [
    { id: 'seeker', guardian_consent_required: true },
    { id: 'provider', guardian_consent_required: false },
  ],
} as unknown as DotNetworkSchema;

const childSeeker = { item_domain: 'seeker', subject_is_minor: true };
const ownSeeker = { item_domain: 'seeker', subject_is_minor: false };

beforeEach(() => {
  authConfig.value = { minorBulkActionsEnabled: false };
  authUser.value = { phoneNumber: '+919000000000', phoneNumberVerified: true };
});

describe('useMinorBulkBlocked', () => {
  it("is true for a child's profile on a guardian-gated domain when bulk is off and the owner gets SMS", () => {
    const { result } = renderHook(() => useMinorBulkBlocked(network, [ownSeeker, childSeeker]));
    expect(result.current).toBe(true);
  });

  it('is false when the owner has no verified phone (codes go by email)', () => {
    authUser.value = { phoneNumber: null, phoneNumberVerified: false };
    const { result } = renderHook(() => useMinorBulkBlocked(network, [childSeeker]));
    expect(result.current).toBe(false);
  });

  it("is false when no selected profile is a child's", () => {
    const { result } = renderHook(() => useMinorBulkBlocked(network, [ownSeeker]));
    expect(result.current).toBe(false);
  });

  it('is false when bulk is on or not configured', () => {
    authConfig.value = {};
    const { result } = renderHook(() => useMinorBulkBlocked(network, [childSeeker]));
    expect(result.current).toBe(false);
  });

  it('does not block before the network has loaded', () => {
    const { result } = renderHook(() => useMinorBulkBlocked(null, [childSeeker]));
    expect(result.current).toBe(false);
  });

  it('does not block on a domain without guardian consent', () => {
    const { result } = renderHook(() =>
      useMinorBulkBlocked(network, [{ item_domain: 'provider', subject_is_minor: true }]),
    );
    expect(result.current).toBe(false);
  });
});
