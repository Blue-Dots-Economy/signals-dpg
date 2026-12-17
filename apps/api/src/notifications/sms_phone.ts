import { normalizeE164Phone } from '@dpg/schemas';

/** A phone that may receive SMS, in E.164: only a verified one unless the caller vouches for it. */
export function smsPhone(phone: string | null, verified: boolean): string | undefined {
  if (!phone || !verified) return undefined;
  return normalizeE164Phone(phone) ?? undefined;
}
