import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';

import { apiConfig } from './api-config';
import {
  emitIdentityChoiceRequired,
  emitMinorAccount,
  emitMinorSessionsDisabled,
  emitSessionScopeRefused,
  emitSessionExpired,
} from './auth-events';
import { askGuardianCode, guardianCodeIdle } from './guardian-code-prompt';
import { readCode } from './api-error';

declare module 'axios' {
  interface AxiosRequestConfig {
    /** Already sent once with a guardian code: a second challenge is not asked again. */
    guardianCodeRetry?: boolean;
    /** The signed-in guardian signs off their child's profile: the code goes to them, not to a parent. */
    guardianSignOff?: boolean;
  }
}

interface FailureBody {
  code?: unknown;
  error?: unknown;
  sent_to?: unknown;
}

interface FailedRequest {
  config?: InternalAxiosRequestConfig;
  response?: { status?: number; data?: FailureBody };
}

function failureCode(data: FailureBody | undefined): string | undefined {
  return data ? readCode({ ...data }) : undefined;
}

/** A refused code: the dialog stays open for another try. */
const CODE_REFUSALS = new Set(['GUARDIAN_OTP_INVALID', 'GUARDIAN_OTP_THROTTLED', 'GUARDIAN_OTP_RATE_LIMITED']);

/** A write, or a read that reveals private details: either may need a guardian code. */
function mayNeedGuardianCode(config: InternalAxiosRequestConfig): boolean {
  const method = (config.method ?? 'get').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') return true;
  const params: unknown = config.params;
  if (params instanceof URLSearchParams) return params.has('reveal');
  return typeof params === 'object' && params !== null && 'reveal' in params;
}

/**
 * A child session's write or reveal (#1111): ask for the guardian's code, then
 * send the IDENTICAL request again with it. The code is bound to the method,
 * route, query and body, so nothing is rebuilt: `config.data` is already the
 * serialised body and goes out byte for byte. Resolves with the retried
 * response, or null when there is nothing to ask (no dialog mounted).
 */
async function retryWithGuardianCode(
  client: AxiosInstance,
  config: InternalAxiosRequestConfig,
  sentTo: string | undefined,
): Promise<{ ok: true; response: unknown } | { ok: false; error: unknown } | null> {
  let outcome: { ok: true; response: unknown } | { ok: false; error: unknown } | null = null;
  const asked = askGuardianCode({
    sentTo,
    reveal: (config.method ?? 'get').toLowerCase() === 'get',
    signOff: config.guardianSignOff === true,
    send: async (otp) => {
      try {
        const response: unknown = await client.request({
          ...config,
          headers: { ...config.headers, 'x-guardian-otp': otp },
          guardianCodeRetry: true,
        });
        outcome = { ok: true, response };
      } catch (err) {
        // A refused code stays in the dialog. Any other answer (412, field
        // errors, 409 ...) closes it and goes to the caller, whose own
        // handling (refetch, field messages) then runs.
        if (CODE_REFUSALS.has(failureCode((err as FailedRequest | null)?.response?.data) ?? '')) throw err;
        outcome = { ok: false, error: err };
      }
    },
  });
  if (!asked) return null;
  try {
    await asked;
  } catch {
    return null;
  }
  return outcome;
}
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
    // A child session (#1111): one guardian code at a time. The dialog's own
    // resend carries its code and must not wait on itself.
    if (!config.guardianCodeRetry && mayNeedGuardianCode(config)) await guardianCodeIdle();
    const method = (config.method ?? 'get').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      let csrf = getCsrfToken();
      // React runs child effects before parent ones, so on a first login the
      // callback page's writes (e.g. the signup domain) can start before the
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
    async (error: unknown) => {
      // Optional chaining: throwing here on a malformed rejection would hide the real failure.
      const failed = error as FailedRequest | undefined;
      const res = failed?.response;
      const code = failureCode(res?.data);
      emitSessionSignals(res, code);
      const config = failed?.config;
      if (res?.status === 428 && code === 'GUARDIAN_OTP_REQUIRED' && config && !config.guardianCodeRetry) {
        const sentTo = typeof res.data?.sent_to === 'string' ? res.data.sent_to : undefined;
        const retried = await retryWithGuardianCode(client, config, sentTo);
        if (!retried) throw error;
        if (!retried.ok) throw retried.error;
        return retried.response;
      }
      logFailure(error);
      throw error;
    },
  );

  return client;
}

/**
 * Raises the app-wide signal a failed response stands for (session gone,
 * minor account, identity choice, minor sessions off, scope refused).
 */
function emitSessionSignals(res: FailedRequest['response'], code: string | undefined): void {
  const sessionIsGone =
    code === 'TOKEN_EXPIRED' ||
    code === 'NO_ACTIVE_SESSION' ||
    // The person this session was bound to is no longer on the sign-in (#1111).
    code === 'SESSION_IDENTITY_GONE' ||
    // Only the auth layer's `{ code: 'UNAUTHORIZED' }`: a route's own
    // `{ error: 'UNAUTHORIZED' }` is a refusal, not a dead session.
    (typeof res?.data?.code === 'string' && res.data.code.toUpperCase() === 'UNAUTHORIZED' && getCsrfToken() !== null);
  if (res?.status === 401 && sessionIsGone) {
    emitSessionExpired();
  }
  // The account belongs to someone aged 18 or under (#1095): the API
  // refuses it on every request, so the app shows why instead of an error.
  if (res?.status === 403 && code === 'MINOR_ACCOUNT') {
    emitMinorAccount();
  }
  // Several people share this sign-in and none is chosen yet (#1111).
  if (res?.status === 409 && code === 'IDENTITY_CHOICE_REQUIRED') {
    emitIdentityChoiceRequired();
  }
  // A child session while minor sessions are turned off. Only for a signed-in
  // browser: the public minor sign-up shows the same code on its own form.
  if (res?.status === 403 && code === 'MINOR_SESSIONS_DISABLED' && getCsrfToken() !== null) {
    emitMinorSessionsDisabled();
  }
  // A route closed to a child's own session (#1111). Every screen gets the
  // same neutral notice; the request still fails for its caller.
  if (res?.status === 403 && code === 'SESSION_SCOPE_NOT_ALLOWED') {
    emitSessionScopeRefused();
  }
}
