/**
 * The account-level steps every signed-in page waits on (signals-dpg#1061):
 * the year of birth, then terms and privacy. Read by `AccountGateHost` on
 * every signed-in route, so a reload or a direct link is gated too.
 *
 * Fails closed: a failed read rejects, and the host shows a blocking error
 * with Retry and Sign out rather than letting the person in unrecorded.
 *
 * @module lib/post-login-gates
 */
import { getAccountAge } from '@/lib/account-api';
import { loadOutstandingConsent, type OutstandingConsent } from '@/lib/consent-gate';
import { resolveHeldDomains } from '@/lib/domain-gate';
import { isGuardianConsentRequiredDomain } from '@/lib/guardian-consent';
import { fetchNetworkConfig } from '@/lib/network-api';

export type AccountGateStep =
  | { kind: 'age' }
  | { kind: 'consent'; outstanding: OutstandingConsent }
  | { kind: 'clear' };

/**
 * Whether the year of birth is still needed: no age stored, and the account
 * holds a profile on a domain where a child's profile needs a guardian. A
 * user with no such profile is asked when it matters (creating one).
 */
export async function needsAccountAge(accountId: string, network: string): Promise<boolean> {
  const { ageKnown } = await getAccountAge(accountId);
  if (ageKnown) return false;
  const held = await resolveHeldDomains(network);
  if (held.length === 0) return false;
  const networkCfg = await fetchNetworkConfig(network);
  return held.some((domainId) => isGuardianConsentRequiredDomain(networkCfg, domainId));
}

/**
 * The next account step. The age comes first: someone aged 18 or under is
 * signed out there and must never be asked to accept terms.
 */
export async function loadAccountGate(
  accountId: string,
  network: string,
  brand: string | null,
): Promise<AccountGateStep> {
  if (await needsAccountAge(accountId, network)) return { kind: 'age' };
  const outstanding = await loadOutstandingConsent(network, brand);
  return outstanding ? { kind: 'consent', outstanding } : { kind: 'clear' };
}
