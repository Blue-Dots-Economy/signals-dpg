import type { FastifyReply, FastifyRequest } from 'fastify';
import { apiConfig } from '@/config';
import { destroySession } from '@/services/auth/browser_session';
import { SESSION_COOKIE, clearSessionCookie } from '@api/plugins/auth/resolve_browser_session';

/**
 * A minor's account cannot stay signed in (#1095): end the browser session.
 * Provisioning refuses the account with `MINOR_ACCOUNT` from now on, so a
 * Bearer-token caller is refused on its next request too. With
 * MINOR_SESSIONS_ENABLED the session is left for the UI, which sends the
 * person to the minor-led sign-up; the stored age still refuses the account.
 */
export async function endMinorSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (apiConfig.minor_sessions_enabled) return;
  const sessionId = request.cookies?.[SESSION_COOKIE];
  if (!sessionId) return;
  await destroySession(sessionId);
  clearSessionCookie(reply);
}
