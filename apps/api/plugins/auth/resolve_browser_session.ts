import type { FastifyReply, FastifyRequest } from 'fastify';
import { authConfig } from '../../src/config';
import { verifyKeycloakToken } from '@/utils/keycloak_token';
import {
  readSession,
  updateSession,
  destroySession,
  safeEqual,
  type BrowserSession,
} from '@/services/auth/browser_session';
import { findIdentitiesBySubject, findIdentityForSubject } from '@/services/accounts/account_store';
import type { IdentityRow } from '@/services/accounts/account_store';
import { usableIdentityRows } from '@/services/auth/minor_sessions';
import { handOverIfAdult } from '@/services/auth/adult_handover';
import { refreshTokens, OidcExchangeError } from '@/services/auth/oidc_exchange';
import {
  resolveHumanSession,
  resolvePendingChoice,
  TOKEN_FAILURES,
  type AuthFailure,
  type SessionResolution,
} from './resolve_session';

export const SESSION_COOKIE = 'sid';
export const CSRF_HEADER = 'x-csrf-token';

/** Refresh this far before expiry rather than waiting for a 401 mid-request. */
const REFRESH_BEFORE_EXPIRY_MS = 30_000;

/**
 * Methods that cannot change state, so they need no CSRF token.
 *
 * The browser attaches the cookie automatically, so cookie auth is open to
 * cross-site requests. `SameSite=Lax` is the browser-side layer; the
 * double-submit token below is the server's own check.
 */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Resolves a browser session from the `sid` cookie (AUTH-VULN-03/04).
 *
 * The cookie carries only an opaque id; the tokens live in Redis and the access
 * token is refreshed here, never by client-side JavaScript. Returns
 * `fallthrough` when there is no usable session so the caller can try the other
 * channels.
 */
export async function resolveBrowserSession(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<SessionResolution> {
  // Unreachable: `keycloak_enabled` is a constant `true`.
  if (!authConfig.keycloak_enabled) return { ok: false, fallthrough: true };

  const sessionId = request.cookies?.[SESSION_COOKIE];
  if (!sessionId) return { ok: false, fallthrough: true };

  const session = await readSession(sessionId);
  if (!session) {
    /**
     * Cookie present but the session is gone (expired, revoked, stale). Clear
     * it so the browser stops re-sending it.
     *
     * `fallthrough`, not a 401: `sid` is a generic name and this host-only
     * clear cannot remove a `sid` set on a parent domain, so a 401 would lock
     * the user out permanently. An unauthenticated request still ends in 401
     * from the later channels.
     */
    clearSessionCookie(reply);
    return { ok: false, fallthrough: true };
  }

  if (!csrfOk(request, session)) {
    request.log.warn(
      { method: request.method, path: request.url.split('?')[0] },
      'Rejected browser-session request: CSRF token missing or mismatched'
    );
    return { ok: false, failure: CSRF_FAILED };
  }

  const refreshed = await currentAccessToken(request, sessionId, session);
  if (!refreshed.ok) {
    if (!refreshed.sessionOver) {
      // Keycloak is unwell. Keep the cookie and the session; fail this one
      // request with the same 503 the bearer path uses for an outage.
      return { ok: false, failure: TOKEN_FAILURES.KEYCLOAK_UNAVAILABLE };
    }
    clearSessionCookie(reply);
    return { ok: false, failure: UNAUTHENTICATED };
  }
  const accessToken = refreshed.accessToken;

  const verified = await verifyKeycloakToken(accessToken);
  if (!verified.ok) {
    /**
     * Only a verdict about the token ends the session.
     *
     * `KEYCLOAK_UNAVAILABLE` / `KEYCLOAK_NOT_CONFIGURED` mean the token's
     * validity is unknown. Destroying sessions there would turn a brief
     * Keycloak restart into a fleet-wide logout, so they map to the same
     * failures as the bearer path (`TOKEN_FAILURES`).
     */
    if (verified.code === 'TOKEN_INVALID' || verified.code === 'TOKEN_EXPIRED') {
      await destroySession(sessionId);
      clearSessionCookie(reply);
      return { ok: false, failure: UNAUTHENTICATED };
    }
    request.log.error(
      { code: verified.code },
      'Could not verify a browser session token; leaving the session intact'
    );
    return { ok: false, failure: TOKEN_FAILURES[verified.code] };
  }

  request.session_subject = verified.claims.sub;
  const binding = await bindIdentity(request, reply, sessionId, session, verified.claims.sub);
  return resolveBinding(request, verified.claims, binding);
}

/** The request's caller from the session's identity binding. */
async function resolveBinding(
  request: FastifyRequest,
  claims: VerifiedClaims,
  binding: Binding,
): Promise<SessionResolution> {
  if (binding.kind === 'failed') return { ok: false, failure: binding.failure };
  if (binding.kind === 'choice_pending') {
    const gated = await resolvePendingChoice(claims, request, binding.accountId);
    if (!gated.ok) return gated;
    request.identity_choice_pending = true;
    return { ok: true };
  }

  const resolved = await resolveHumanSession(claims, request, binding.row);
  if (resolved.ok && binding.row?.role === 'child') {
    request.subject_scope = { identity_id: binding.row.id };
  }
  return resolved;
}

type VerifiedClaims = Extract<Awaited<ReturnType<typeof verifyKeycloakToken>>, { ok: true }>['claims'];

type Binding =
  | { kind: 'bound'; row: IdentityRow | undefined }
  | { kind: 'choice_pending'; accountId: string }
  | { kind: 'failed'; failure: AuthFailure };

/**
 * Which identity row this session acts as. A stored `identityId` must still
 * belong to the token's `sub`, else the session ends. Without one: no row
 * leaves first sign-in to provisioning, a single row is bound and stored, and
 * several rows wait for the person to choose.
 */
async function bindIdentity(
  request: FastifyRequest,
  reply: FastifyReply,
  sessionId: string,
  session: BrowserSession,
  sub: string,
): Promise<Binding> {
  try {
    if (session.identityId !== undefined) {
      const row = await findIdentityForSubject(session.identityId, sub);
      // Kept, not destroyed: the session works again if the setting is turned back on.
      if (row && usableIdentityRows([row]).length === 0) return { kind: 'failed', failure: MINOR_SESSIONS_DISABLED };
      if (row) return await bindAdultHandover(request, sessionId, row, sub);
      await destroySession(sessionId);
      clearSessionCookie(reply);
      return { kind: 'failed', failure: SESSION_IDENTITY_GONE };
    }
    const all = await findIdentitiesBySubject(sub);
    const rows = usableIdentityRows(all);
    if (rows.length === 0 && all.length > 0) return { kind: 'failed', failure: MINOR_SESSIONS_DISABLED };
    if (rows.length > 1) {
      // Every row of one sign-in belongs to one account; anything else is refused.
      const accountIds = new Set(rows.map((r) => r.userId));
      const [accountId] = accountIds;
      if (accountIds.size !== 1 || accountId === undefined) {
        request.log.error('browser session: identity rows of one sign-in name different accounts');
        return { kind: 'failed', failure: IDENTITY_LOOKUP_FAILED };
      }
      return { kind: 'choice_pending', accountId };
    }
    const [row] = rows;
    if (!row) return { kind: 'bound', row };
    await updateSession(sessionId, { identityId: row.id });
    return await bindAdultHandover(request, sessionId, row, sub);
  } catch (err) {
    request.log.error({ err }, 'browser session: identity lookup failed');
    return { kind: 'failed', failure: IDENTITY_LOOKUP_FAILED };
  }
}

/**
 * A child row whose subject is now an adult is handed over first (#1110), and
 * the session moves to the new owner row so the same request runs as the
 * young adult's own account.
 */
async function bindAdultHandover(
  request: FastifyRequest,
  sessionId: string,
  row: IdentityRow,
  sub: string,
): Promise<Binding> {
  if (row.role !== 'child') return { kind: 'bound', row };
  const handover = await handOverIfAdult(row, sub, request.log);
  if (handover.kind === 'gone') {
    // Another request handed this row over first: bind the new owner row, never the deleted child row.
    const owner = usableIdentityRows(await findIdentitiesBySubject(sub)).find((r) => r.role === 'owner');
    if (!owner) return { kind: 'failed', failure: SESSION_IDENTITY_GONE };
    await updateSession(sessionId, { identityId: owner.id });
    return { kind: 'bound', row: owner };
  }
  if (handover.kind !== 'handed_over') return { kind: 'bound', row };
  await updateSession(sessionId, { identityId: handover.row.id });
  return { kind: 'bound', row: handover.row };
}

/**
 * Double-submit CSRF check.
 *
 * The token is minted per session and returned to the UI by `GET /auth/session`
 * (readable JSON, not a cookie), so only same-origin script can learn it. A
 * cross-site form POST carries the cookie but cannot read that response, so it
 * cannot supply the header.
 */
function csrfOk(request: FastifyRequest, session: BrowserSession): boolean {
  if (SAFE_METHODS.has(request.method)) return true;
  const header = request.headers[CSRF_HEADER];
  if (typeof header !== 'string' || header.length === 0) return false;
  return safeEqual(header, session.csrfToken);
}

/**
 * In-flight refreshes, keyed by session.
 *
 * A page load fires several requests that all see the same near-expiry token.
 * With Keycloak's "Revoke Refresh Token" enabled only the first refresh is
 * honoured and the rest get `invalid_grant`, so concurrent requests share one
 * refresh promise.
 *
 * Per-process only. A race between pods is recovered by the `invalid_grant`
 * re-read in `refreshAccessToken`.
 */
const refreshesInFlight = new Map<string, Promise<RefreshOutcome>>();

type RefreshOutcome =
  | { ok: true; accessToken: string }
  /** The grant is spent or revoked: this session is genuinely over. */
  | { ok: false; sessionOver: true }
  /** Keycloak is unwell: the session survives, this one request fails. */
  | { ok: false; sessionOver: false };

/**
 * The session's access token, refreshed if it is at or near expiry.
 *
 * A rejected grant ends the session. A 5xx or timeout means Keycloak is unwell,
 * so the session survives and only this request fails.
 */
async function currentAccessToken(
  request: FastifyRequest,
  sessionId: string,
  session: BrowserSession
): Promise<RefreshOutcome> {
  if (session.accessTokenExp - Date.now() > REFRESH_BEFORE_EXPIRY_MS) {
    return { ok: true, accessToken: session.accessToken };
  }

  const existing = refreshesInFlight.get(sessionId);
  if (existing) return existing;

  const attempt = refreshAccessToken(request, sessionId, session).finally(() => {
    refreshesInFlight.delete(sessionId);
  });
  refreshesInFlight.set(sessionId, attempt);
  return attempt;
}

async function refreshAccessToken(
  request: FastifyRequest,
  sessionId: string,
  session: BrowserSession
): Promise<RefreshOutcome> {
  try {
    const refreshed = await refreshTokens(session.refreshToken);
    const updated = await updateSession(sessionId, {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      accessTokenExp: refreshed.accessTokenExp,
      refreshTokenExp: refreshed.refreshTokenExp,
    });
    // `updateSession` returns null only when the row vanished mid-refresh —
    // a concurrent logout. The freshly minted tokens have nowhere to live.
    if (!updated) {
      // Logged because it is otherwise invisible: it separates "the store lost
      // the session" from "the grant was refused", which look identical from
      // the browser.
      request.log.warn(
        'Browser session refresh succeeded but its session row was gone; ending session'
      );
      return { ok: false, sessionOver: true };
    }
    return { ok: true, accessToken: refreshed.accessToken };
  } catch (err) {
    const rejected = err instanceof OidcExchangeError && err.isGrantRejected;

    if (!rejected) {
      request.log.error(
        { err: err instanceof Error ? err.message : 'refresh failed' },
        'Browser session refresh could not complete; leaving the session intact'
      );
      return { ok: false, sessionOver: false };
    }

    /**
     * The grant was rejected — but another worker rotating the same token would
     * look identical from here. Re-read before destroying: if the stored token
     * has moved on, that race is what happened and the session is fine.
     */
    const current = await readSession(sessionId);
    if (current && current.accessToken !== session.accessToken) {
      return { ok: true, accessToken: current.accessToken };
    }

    request.log.warn(
      { err: err instanceof Error ? err.message : 'refresh rejected' },
      'Browser session refresh token was rejected; ending session'
    );
    await destroySession(sessionId);
    return { ok: false, sessionOver: true };
  }
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

const UNAUTHENTICATED = {
  status: 401 as const,
  code: 'UNAUTHORIZED',
  error: 'Unauthorized',
  message: 'Missing or invalid authentication',
};

const SESSION_IDENTITY_GONE: AuthFailure = {
  status: 401,
  code: 'SESSION_IDENTITY_GONE',
  error: 'Unauthorized',
  message: 'This sign-in is no longer available; please sign in again',
};

const MINOR_SESSIONS_DISABLED: AuthFailure = {
  status: 403,
  code: 'MINOR_SESSIONS_DISABLED',
  error: 'Forbidden',
  message: 'Separate sign-ins for children are not available here',
};

const IDENTITY_LOOKUP_FAILED: AuthFailure = {
  status: 500,
  code: 'PROVISIONING_FAILED',
  error: 'Internal Server Error',
  message: 'Could not resolve the local user record',
};

const CSRF_FAILED = {
  status: 403 as const,
  code: 'CSRF_TOKEN_INVALID',
  error: 'Forbidden',
  message: 'Missing or invalid CSRF token',
};
