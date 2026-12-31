import type { CoordinatorScope } from '@/services/authz/profile_reach';
import type { AccountRow } from './account_store';

/**
 * Whether the caller's org brought this person in, so it may read the
 * account and write its state (age, account consent). A call that names no
 * coordinator and is not an owner's reaches nothing. A call with an old org id
 * (`old_org`) reaches only the people that id's coordinator brought in (until #1270).
 */
export function isOnboardingAccount(
  caller: { org_id: string; scope: CoordinatorScope; old_org?: { coordinator_id: string } },
  account: Pick<AccountRow, 'onboardedByOrgId' | 'onboardedByCoordinatorId'>,
): boolean {
  if (caller.scope.kind === 'missing' || account.onboardedByOrgId !== caller.org_id) return false;
  return caller.old_org === undefined || account.onboardedByCoordinatorId === caller.old_org.coordinator_id;
}
