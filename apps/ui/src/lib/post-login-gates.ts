/**
 * The account-level steps after sign-in, shared by the OTP page and the OIDC
 * callback (signals-dpg#1061): the year of birth, then terms and privacy.
 * Both are asked once a session exists; nothing is looked up before sign-in.
 *
 * @module lib/post-login-gates
 */
import { getAccountAge } from '@/lib/account-api';
import { loadOutstandingConsent, type OutstandingConsent } from '@/lib/consent-gate';
import { resolveHeldDomains } from '@/lib/domain-gate';
import { isGuardianConsentRequiredDomain } from '@/lib/guardian-consent';
import { fetchNetworkConfig } from '@/lib/network-api';

/**
 * Whether to ask the account holder's year of birth before landing: none is
 * stored and they hold a profile on a guardian-gated domain. Someone aged 18
 * or under is refused at sign-in (`MINOR_ACCOUNT`) once an age is stored, so
 * there is nothing else to gate.
 *
 * Best-effort: a failed lookup returns false and the user lands. The home-page
 * gate is a backstop and the server-side gates are the real control.
 *
 * `heldDomains` is the caller's already-resolved held-domain list, if any.
 */
export async function needsAccountAge(
  accountId: string,
  network: string,
  heldDomains: string[] | null,
): Promise<boolean> {
  try {
    const { ageKnown } = await getAccountAge(accountId);
    if (ageKnown) return false;

    // Judged on domains the user already holds a profile in, as home-page
    // does; a user with no profile is asked when it matters.
    const held = heldDomains ?? (await resolveHeldDomains(network));
    if (held.length === 0) return false;

    const networkCfg = await fetchNetworkConfig(network);
    return held.some((domainId) => isGuardianConsentRequiredDomain(networkCfg, domainId));
  } catch {
    return false;
  }
}

/**
 * Terms/privacy still owed by the signed-in account, or null. Fails open: a
 * failed read lands the user, and the gate asks again on the next sign-in.
 */
export async function outstandingAccountConsent(
  network: string,
  brand: string | null,
): Promise<OutstandingConsent | null> {
  try {
    return await loadOutstandingConsent(network, brand);
  } catch {
    return null;
  }
}
