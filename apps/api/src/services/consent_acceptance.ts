import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import type { DbOrTx } from './item_service';

/**
 * True when the user's latest user-level terms row and latest privacy row for
 * the network are both `given`, at any version. A withdrawal is a newer row,
 * so it takes the consent away until it is given again. This is the
 * prerequisite for recording `profile_creation` consent, which lets the live
 * gate check `hasAcceptedProfileConsent` alone.
 */
export async function hasAcceptedTermsAndPrivacy(
  exec: DbOrTx,
  userId: string,
  network: string,
): Promise<boolean> {
  const rows = await exec
    .select({ category: consent_record.consentCategory, decision: consent_record.decision })
    .from(consent_record)
    .where(
      and(
        eq(consent_record.userId, userId),
        eq(consent_record.level, 'user'),
        eq(consent_record.network, network),
        inArray(consent_record.consentCategory, ['terms', 'privacy']),
      ),
    )
    .orderBy(desc(consent_record.seq));
  const latest = new Map<string, string>();
  for (const r of rows) if (!latest.has(r.category)) latest.set(r.category, r.decision);
  return latest.get('terms') === 'given' && latest.get('privacy') === 'given';
}

/**
 * The decision of the item's latest `profile_creation` row, or null when none
 * was ever recorded.
 *
 * Keyed on `itemId` alone, as `promoteItemOnProfileConsent` is: keying on the
 * item's `created_by` would miss consent recorded by another user (on-behalf
 * or bulk profiles) and demote the item on its next edit.
 *
 * Reads `consent_record`, not the `user.terms_accepted`/`privacy_accepted`
 * flags.
 */
export async function latestProfileConsentDecision(
  exec: DbOrTx,
  itemId: string,
): Promise<string | null> {
  const [row] = await exec
    .select({ decision: consent_record.decision })
    .from(consent_record)
    .where(
      and(
        eq(consent_record.level, 'item'),
        eq(consent_record.consentCategory, 'profile_creation'),
        eq(consent_record.itemId, itemId),
      ),
    )
    .orderBy(desc(consent_record.seq))
    .limit(1);
  return row?.decision ?? null;
}

/**
 * True when the item's latest `profile_creation` row is `given`: the consent gate
 * for making a profile live. Because terms and privacy are required first, it
 * also implies user-level consent.
 */
export async function hasAcceptedProfileConsent(
  exec: DbOrTx,
  itemId: string,
): Promise<boolean> {
  return (await latestProfileConsentDecision(exec, itemId)) === 'given';
}
