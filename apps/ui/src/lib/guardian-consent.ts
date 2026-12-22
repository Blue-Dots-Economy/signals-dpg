import axios from 'axios';
import { toast } from 'sonner';
import type { TFunction } from 'i18next';
import type { DotNetworkSchema } from '@/engine/types';
import { apiErrorMessage } from '@/lib/api-error';

/**
 * Whether a domain needs guardian consent for a minor's profile.
 * Mirrors apps/api/src/services/minor.ts; the server is authoritative and this
 * only decides which UI to render.
 */
export function isGuardianConsentRequiredDomain(
  network: DotNetworkSchema,
  domainId: string,
): boolean {
  return network.domains.find((d) => d.id === domainId)?.guardian_consent_required ?? false;
}

/**
 * Age from a birth year. The UI collects only the year, so age is
 * `currentYear - birthYear`, the same rule the server applies.
 */
export function ageFromBirthYear(year: number, now: Date = new Date()): number {
  return now.getFullYear() - year;
}

/** The birth year for an age, the inverse of `ageFromBirthYear`. */
export function birthYearFromAge(age: number, now: Date = new Date()): number {
  return now.getFullYear() - age;
}

/**
 * Mirrors the server's `isMinor` (apps/api/src/services/minor.ts): `age <= 18`,
 * so the whole boundary year counts as U18 (fail-closed, no birth month). Only
 * decides what the UI shows (the sign-up hand-over notice, the child's year
 * list); the API refuses a minor's account and checks a child's year itself.
 */
export function isMinorFromAge(age: number): boolean {
  return age <= MINOR_MAX_AGE;
}

/** Oldest age that counts as a minor (inclusive). */
export const MINOR_MAX_AGE = 18;

/**
 * Toasts a guardian OTP-send failure: 429 and 503 get shared copy, anything
 * else `apiErrorMessage` with the caller's fallback.
 */
export function toastGuardianSendError(
  err: unknown,
  t: TFunction,
  fallback: { key: string; def: string },
): void {
  const status = axios.isAxiosError(err) ? err.response?.status : undefined;
  if (status === 429) {
    toast.error(t('u18.guardian_error_rate_limited', 'Too many attempts. Please try again shortly.'));
  } else if (status === 503) {
    toast.error(
      t('u18.guardian_error_otp_unavailable', "Guardian confirmation isn't available on this instance right now."),
    );
  } else {
    toast.error(apiErrorMessage(err, t, t(fallback.key, fallback.def)));
  }
}
