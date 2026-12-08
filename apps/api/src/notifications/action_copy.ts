/**
 * Recipient-role classification for action notifications (seeker | provider).
 * The copy itself is notification-service template content; Signals sends the
 * true action type and the recipient's domain id, and NS policies choose the
 * template. This role feeds the counterparty-name lookup.
 */

export type RecipientRole = 'seeker' | 'provider';

/**
 * Domains that get "provider" copy across networks; every other domain gets
 * "seeker" copy. Extend as networks are onboarded.
 */
const PROVIDER_LIKE_DOMAINS = new Set([
  'provider',
  'service_provider',
  'coaching_center',
  'tutor',
  'individual_tutor_weera_counsellor',
  'practitioner',
]);

export function resolveRecipientRole(domain: string): RecipientRole {
  return PROVIDER_LIKE_DOMAINS.has(domain) ? 'provider' : 'seeker';
}

/** Fallback name when a provider's service name can't be resolved. */
export const FALLBACK_SERVICE_NAME = 'the service provider';
