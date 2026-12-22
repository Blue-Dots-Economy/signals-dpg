import { apiConfig } from '@/config';

const DISABLED_MESSAGE = 'Separate sign-ins for children are not available here';

/**
 * Whether child sign-ins (`child` rows in `user_identities`) are on. Every
 * path that writes a child row checks this first. Rows written while the
 * setting was on stay when it is turned off, so every path that reads one
 * checks it too: a child login, a request on a child session and a child
 * choice are refused, and the chooser offers only the account holder.
 */
export function minorSessionsGate():
  | { ok: true }
  | { ok: false; code: 'MINOR_SESSIONS_DISABLED'; message: string } {
  if (apiConfig.minor_sessions_enabled) return { ok: true };
  return { ok: false, code: 'MINOR_SESSIONS_DISABLED', message: DISABLED_MESSAGE };
}

/** The identity rows a sign-in may use now: child rows only while the setting is on. */
export function usableIdentityRows<T extends { role: string }>(rows: T[]): T[] {
  return apiConfig.minor_sessions_enabled ? rows : rows.filter((row) => row.role !== 'child');
}
