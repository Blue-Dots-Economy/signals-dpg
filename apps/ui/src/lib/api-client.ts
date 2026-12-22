import axios from 'axios';

import { apiConfig } from './api-config';
import { emitMinorAccount, emitSessionExpired } from './auth-events';
import { currentBffSession, getCsrfToken } from './bff-session';

/**
 * Logs a failed request for support: method, path, status, code and request id
 * only, never the body, which can hold the person's input.
 */
function logFailure(error: unknown): void {
  const e = error as {
    code?: string;
    config?: { method?: string; url?: string };
    response?: { status?: number; data?: { error?: unknown }; headers?: Record<string, unknown> };
  } | null;
  if (!e?.config || e.code === 'ERR_CANCELED') return;
  const where = { method: e.config.method, url: e.config.url };
  const res = e.response;
  if (!res) {
    console.warn('[api] request did not reach the server', where);
    return;
  }
  if ((res.status ?? 0) < 500) return;
  console.error('[api] request failed', {
    ...where,
    status: res.status,
    code: typeof res.data?.error === 'string' ? res.data.error : undefined,
    requestId: res.headers?.['x-request-id'],
  });
}

export function createApiClient() {
  const client = axios.create({
    baseURL: apiConfig.getUrl(),
    withCredentials: true,
    headers: {
      'Content-Type': 'application/json',
    },
  });

  // No Authorization header: the session is an httpOnly cookie the browser
  // attaches (`withCredentials`). Cookies also go on cross-site requests, so
  // state-changing calls carry a CSRF token the API checks against the session.
  client.interceptors.request.use(async (config) => {
    const method = (config.method ?? 'get').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      let csrf = getCsrfToken();
      // React runs child effects before parent ones, so on a first login the
      // callback page's writes (e.g. the parked consent) can start before the
      // AuthProvider's `fetchBffSession()` has populated the token, and the
      // write would get a 403. Awaiting here closes that race. `currentBffSession`
      // uses `fetch`, not this client, so there is no recursion.
      if (!csrf) {
        await currentBffSession();
        csrf = getCsrfToken();
      }
      if (csrf) config.headers['x-csrf-token'] = csrf;
    }
    return config;
  });

  /**
   * Raises `emitSessionExpired()` on a 401 that means the session is gone, so
   * auth-context can end the client session. A session dying mid-use is
   * detected only here (`fetchSession` runs on mount only).
   *
   * `UNAUTHORIZED` alone also answers an anonymous caller, so it counts only
   * when `getCsrfToken() !== null` (this browser held a session; a 401 does not
   * clear it). The gate sits here, not in the handler, because the emit is
   * latched once per page and an anonymous 401 would spend the latch.
   * `TOKEN_EXPIRED` covers the Bearer-token path (resolve_session.ts), which has
   * no CSRF token. `NO_ACTIVE_SESSION` is still matched, though the API no longer emits it.
   *
   * A 401 from a route the user may not call stays an ordinary error, and a 5xx
   * never qualifies: the API answers a dependency outage with 503 so it does not
   * read as a logout (see `bff-session.ts`'s `unknown`).
   */
  client.interceptors.response.use(
    (response) => response,
    (error: unknown) => {
      // Optional chaining: throwing here on a malformed rejection would hide the real failure.
      const res = (error as { response?: { status?: number; data?: { code?: string } } } | undefined)
        ?.response;
      const code = res?.data?.code;
      const sessionIsGone =
        code === 'TOKEN_EXPIRED' ||
        code === 'NO_ACTIVE_SESSION' ||
        (code === 'UNAUTHORIZED' && getCsrfToken() !== null);
      if (res?.status === 401 && sessionIsGone) {
        emitSessionExpired();
      }
      // The account belongs to someone aged 18 or under (#1095): the API
      // refuses it on every request, so the app shows why instead of an error.
      if (res?.status === 403 && code === 'MINOR_ACCOUNT') {
        emitMinorAccount();
      }
      logFailure(error);
      return Promise.reject(error);
    },
  );

  return client;
}
