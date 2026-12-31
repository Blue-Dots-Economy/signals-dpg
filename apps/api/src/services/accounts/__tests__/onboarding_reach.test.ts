import { describe, expect, it } from 'vitest';

import { isOnboardingAccount } from '../onboarding_reach';

const ORG = '11111111-1111-4111-8111-111111111111';
const ASHA = '33333333-3333-4333-8333-333333333333';
const RAVI = '44444444-4444-4444-8444-444444444444';

const caller = { org_id: ORG, scope: { kind: 'coordinator', coordinator_id: ASHA } } as const;
const withOldId = { ...caller, old_org: { coordinator_id: ASHA } };
const broughtInBy = (coordinator: string | null, org: string | null = ORG) => ({
  onboardedByOrgId: org,
  onboardedByCoordinatorId: coordinator,
});

describe('isOnboardingAccount', () => {
  it.each([ASHA, RAVI, null])('lets a call with the new organisation id reach the whole organisation (%s)', (coordinator) => {
    expect(isOnboardingAccount(caller, broughtInBy(coordinator))).toBe(true);
  });

  it('limits an old organisation id to the people its coordinator brought in', () => {
    expect(isOnboardingAccount(withOldId, broughtInBy(ASHA))).toBe(true);
    expect(isOnboardingAccount(withOldId, broughtInBy(RAVI))).toBe(false);
    expect(isOnboardingAccount(withOldId, broughtInBy(null))).toBe(false);
  });

  it('refuses another organisation, and a call with no scope', () => {
    expect(isOnboardingAccount(withOldId, broughtInBy(ASHA, RAVI))).toBe(false);
    expect(isOnboardingAccount({ ...caller, scope: { kind: 'missing' } }, broughtInBy(ASHA))).toBe(false);
  });
});
