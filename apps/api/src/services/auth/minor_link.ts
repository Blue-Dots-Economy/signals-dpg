import { redis } from '@api/db/secondary/redis';
import { findIdentitiesBySubject } from '@/services/accounts/account_store';
import { readMinorSignupMark, releaseMinorSignupUser } from '@/services/auth/participant_identity';

/** The Redis key of the pending minor sign-up waiting on a login with this `sub`. */
export const minorLinkKey = (sub: string): string => `minorlink:${sub}`;

/** Whether a minor sign-up is waiting on a login with this `sub`. */
export async function hasPendingMinorLink(sub: string): Promise<boolean> {
  return (await redis.exists(minorLinkKey(sub))) > 0;
}

/**
 * Releases a realm user that no minor sign-up uses any more: the user is
 * marked, no child row is bound to it and no pending link waits on it. The mark
 * and the name the guardian typed are cleared, and the holder of the contact
 * signs up as anyone else would. Returns whether the user was released. Throws when Keycloak cannot be read or written.
 */
export async function releaseStrayMinorSignupMark(sub: string): Promise<boolean> {
  if ((await readMinorSignupMark(sub)) !== 'marked') return false;
  if ((await findIdentitiesBySubject(sub)).length > 0) return false;
  if (await hasPendingMinorLink(sub)) return false;
  await releaseMinorSignupUser(sub);
  return true;
}
