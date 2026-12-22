import { redis } from '@api/db/secondary/redis';
import { findIdentitiesBySubject } from '@/services/accounts/account_store';
import { readMinorSignupMark, setMinorSignupMark } from '@/services/auth/participant_identity';

/** The Redis key of the pending minor sign-up waiting on a login with this `sub`. */
export const minorLinkKey = (sub: string): string => `minorlink:${sub}`;

/** Whether a minor sign-up is waiting on a login with this `sub`. */
export async function hasPendingMinorLink(sub: string): Promise<boolean> {
  return (await redis.exists(minorLinkKey(sub))) > 0;
}

/**
 * Clears the minor sign-up mark on a realm user that no sign-up uses any more:
 * the user is marked, no child row is bound to it and no pending link waits on
 * it. The holder of the contact can then sign up as anyone else would. Returns
 * whether the mark was cleared. Throws when Keycloak cannot be read or written.
 */
export async function releaseStrayMinorSignupMark(sub: string): Promise<boolean> {
  if ((await readMinorSignupMark(sub)) !== 'marked') return false;
  if ((await findIdentitiesBySubject(sub)).length > 0) return false;
  if (await hasPendingMinorLink(sub)) return false;
  await setMinorSignupMark(sub, false);
  return true;
}
