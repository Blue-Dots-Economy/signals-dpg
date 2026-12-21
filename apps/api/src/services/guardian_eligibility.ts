import { db } from '@api/db/postgres/drizzle_config';
import { findAccountById, type AccountRow } from '@/services/accounts/account_store';
import { isMinor } from '@/services/minor';
import type { DbOrTx } from '@/services/db_types';

/** `created_by` of guardian accounts made by the guardian backfill (adhoc-scripts, #1095). */
export const GUARDIAN_BACKFILL_ACTOR = 'service:backfill-1095';

/**
 * Who may act as the guardian of a minor's profile (#1095): an account whose
 * stored age is known and adult, or a guardian account the backfill created
 * (no age recorded; its OTP-verified guardian contact stood in for it).
 */
export function isEligibleGuardian(account: Pick<AccountRow, 'age' | 'createdBy'> | null): boolean {
  if (!account) return false;
  if (account.age !== null) return !isMinor(account.age);
  return account.createdBy === GUARDIAN_BACKFILL_ACTOR;
}

export async function isEligibleGuardianAccount(accountId: string, exec: DbOrTx = db): Promise<boolean> {
  return isEligibleGuardian(await findAccountById(accountId, exec));
}

export const GUARDIAN_MUST_BE_ADULT = {
  error: 'GUARDIAN_MUST_BE_ADULT',
  message: "A minor's profile needs a parent or guardian aged over 18 to confirm it.",
} as const;

/** The owner's stored age and whether they may act as a guardian (one account read). */
export async function readOwnerGuardianStatus(
  ownerUserId: string,
  exec: DbOrTx = db,
): Promise<{ age: number | null; eligibleGuardian: boolean }> {
  const account = await findAccountById(ownerUserId, exec);
  return { age: account?.age ?? null, eligibleGuardian: isEligibleGuardian(account) };
}
