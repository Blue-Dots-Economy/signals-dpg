import { and, eq } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import { findAccountById, type AccountRow } from '@/services/accounts/account_store';
import { isMinor } from '@/services/minor';
import { guardianUserConsentRow } from '@/services/guardian_consent_rows';
import { recordConsent } from '@/services/consent/ledger';
import type { DbOrTx } from '@/services/db_types';

/** `created_by` of guardian accounts made by the guardian backfill (adhoc-scripts, #1095). */
export const GUARDIAN_BACKFILL_ACTOR = 'service:backfill-1095';

/** The user-level consent category a guardian of unknown age records to confirm they are an adult. */
export const ADULT_DECLARATION = 'adult_declaration' as const;

export interface GuardianFacts {
  age: AccountRow['age'];
  createdBy: AccountRow['createdBy'];
  /** The account holds a user-level `adult_declaration` consent row. */
  hasAdultDeclaration: boolean;
}

/**
 * Who may act as the guardian of a minor's profile (#1095): an account whose
 * stored age is known and adult, or an account with no age that either the
 * guardian backfill created (its OTP-verified guardian contact stood in for
 * it) or whose holder recorded an adult declaration. A known minor age always
 * wins over a declaration.
 */
export function isEligibleGuardian(account: GuardianFacts | null): boolean {
  if (!account) return false;
  if (account.age !== null) return !isMinor(account.age);
  return account.createdBy === GUARDIAN_BACKFILL_ACTOR || account.hasAdultDeclaration;
}

/** Whether the account has recorded an adult declaration (any network, any version). */
export async function hasAdultDeclaration(accountId: string, exec: DbOrTx = db): Promise<boolean> {
  const rows = await exec
    .select({ id: consent_record.id })
    .from(consent_record)
    .where(
      and(
        eq(consent_record.userId, accountId),
        eq(consent_record.level, 'user'),
        eq(consent_record.consentCategory, ADULT_DECLARATION),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Records the guardian's own adult declaration as a user-level consent row. */
export async function recordAdultDeclaration(
  exec: DbOrTx,
  args: { accountId: string; network: string; documentVersion: number },
): Promise<void> {
  await recordConsent(
    exec,
    [
      guardianUserConsentRow({
        category: ADULT_DECLARATION,
        userId: args.accountId,
        network: args.network,
        documentVersion: args.documentVersion,
        source: 'guardian',
      }),
    ],
    { actor: `account:${args.accountId}`, channel: 'self' },
  );
}

/** The guardian facts of an account, or null when it does not exist. */
export async function readGuardianFacts(
  account: AccountRow | null,
  exec: DbOrTx = db,
): Promise<GuardianFacts | null> {
  if (!account) return null;
  // The declaration only matters when no age is stored and the backfill did not vouch for the account.
  const needsDeclaration = account.age === null && account.createdBy !== GUARDIAN_BACKFILL_ACTOR;
  const declared = needsDeclaration ? await hasAdultDeclaration(account.id, exec) : false;
  return { age: account.age, createdBy: account.createdBy, hasAdultDeclaration: declared };
}

export async function isEligibleGuardianAccount(accountId: string, exec: DbOrTx = db): Promise<boolean> {
  return isEligibleGuardian(await readGuardianFacts(await findAccountById(accountId, exec), exec));
}

export const GUARDIAN_MUST_BE_ADULT = {
  error: 'GUARDIAN_MUST_BE_ADULT',
  message: "A minor's profile needs a parent or guardian aged over 18 to confirm it.",
} as const;

/** The owner's stored age and whether they may act as a guardian. */
export async function readOwnerGuardianStatus(
  ownerUserId: string,
  exec: DbOrTx = db,
): Promise<{ age: number | null; eligibleGuardian: boolean }> {
  const account = await findAccountById(ownerUserId, exec);
  return {
    age: account?.age ?? null,
    eligibleGuardian: isEligibleGuardian(await readGuardianFacts(account, exec)),
  };
}
