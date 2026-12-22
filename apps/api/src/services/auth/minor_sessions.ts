import { apiConfig } from '@/config';

/**
 * Whether a child sign-in (a `child` row in `user_identities`) may be created.
 * Every path that writes one checks this first, so the rows never exist while
 * `MINOR_SESSIONS_ENABLED` is off.
 */
export function minorSessionsGate():
  | { ok: true }
  | { ok: false; code: 'MINOR_SESSIONS_DISABLED'; message: string } {
  if (apiConfig.minor_sessions_enabled) return { ok: true };
  return { ok: false, code: 'MINOR_SESSIONS_DISABLED', message: 'Separate sign-ins for children are not available here' };
}
