import type { CoordinatorScope } from '@/services/authz/profile_reach';
import type { AccountRow } from './account_store';

/**
 * Whether an org call brought this person in, so it may write their account
 * state (age, account consent): the coordinator that onboarded them, or that
 * org's owner.
 */
export function isOnboardingAccount(
  caller: { org_id: string; scope: CoordinatorScope },
  account: Pick<AccountRow, 'onboardedByOrgId' | 'onboardedByCoordinatorId'>,
): boolean {
  if (account.onboardedByOrgId !== caller.org_id) return false;
  const { scope } = caller;
  return scope.kind === 'org' || (scope.kind === 'coordinator' && account.onboardedByCoordinatorId === scope.coordinator_id);
}
