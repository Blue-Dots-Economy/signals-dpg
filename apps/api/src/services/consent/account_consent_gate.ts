/**
 * Spec §2g (#1061): after an account withdraws platform terms or privacy on a
 * network, writes on that network answer `422 consent_required` until the
 * consent is given again. An account that never gave consent is not affected
 * here; the create paths already ask for the consent they need.
 *
 * @module apps/api/services/consent/account_consent_gate
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import type { DbOrTx } from '@/services/db_types';

export const CONSENT_WITHDRAWN = {
  status: 422 as const,
  error: 'CONSENT_REQUIRED',
  message: 'Platform terms or privacy consent was withdrawn on this network; give it again before making changes.',
};

/** The profile's own consent was withdrawn, so it cannot be made live (#1283). */
export const PROFILE_CONSENT_WITHDRAWN = {
  status: 422 as const,
  error: 'CONSENT_REQUIRED',
  message: 'Consent for this profile was withdrawn; give it again before resuming the profile.',
};

/** Whether the latest terms or privacy row of the account on this network is a withdrawal. */
export async function accountConsentWithdrawn(accountId: string, network: string, exec: DbOrTx = db): Promise<boolean> {
  const latest = await exec
    .selectDistinctOn([consent_record.consentCategory], { decision: consent_record.decision })
    .from(consent_record)
    .where(
      and(
        eq(consent_record.userId, accountId),
        eq(consent_record.level, 'user'),
        eq(consent_record.network, network),
        inArray(consent_record.consentCategory, ['terms', 'privacy']),
      ),
    )
    .orderBy(consent_record.consentCategory, desc(consent_record.seq));
  return latest.some((r) => r.decision === 'withdrawn');
}

/** The refusal for a write on behalf of `accountId` on `network`, or null. */
export async function withdrawnConsentRefusal(
  accountId: string,
  network: string,
  exec: DbOrTx = db,
): Promise<typeof CONSENT_WITHDRAWN | null> {
  return (await accountConsentWithdrawn(accountId, network, exec)) ? CONSENT_WITHDRAWN : null;
}
