import type { CoordinatorScope } from '@/services/authz/profile_reach';
import type { AccountRow } from './account_store';

/**
 * Whether the caller's org brought this person in, so it may read the
 * account and write its state (age, account consent). A call that names no
 * coordinator and is not an owner's reaches nothing.
 */
export function isOnboardingAccount(
  caller: { org_id: string; scope: CoordinatorScope },
  account: Pick<AccountRow, 'onboardedByOrgId'>,
): boolean {
  return caller.scope.kind !== 'missing' && account.onboardedByOrgId === caller.org_id;
}
