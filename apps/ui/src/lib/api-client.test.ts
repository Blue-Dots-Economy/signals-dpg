import { describe, it, expect, vi, beforeEach } from 'vitest';

// Capture the interceptors the module registers, without a real axios instance
// or network. `use` is what we assert against.
const requestUse = vi.fn();
const responseUse = vi.fn();
/** The client's own `request`, used to send a request again with the guardian's code. */
const clientRequest = vi.fn();
vi.mock('axios', () => ({
  default: {
    create: () => ({
      interceptors: {
        request: { use: requestUse },
        response: { use: responseUse },
      },
      request: (config: unknown) => clientRequest(config),
    }),
  },
}));
vi.mock('./api-config', () => ({ apiConfig: { getUrl: () => 'http://api.test' } }));
/**
 * `getCsrfToken` is the non-React signal for "this browser holds a session".
 * The interceptor gates on it, so it has to be controllable here.
 */
let csrfToken: string | null = 'the-csrf-token';
vi.mock('./bff-session', () => ({
  getCsrfToken: () => csrfToken,
  fetchBffSession: vi.fn(async () => ({ authenticated: true })),
}));

const emitSessionExpired = vi.fn();
const emitMinorAccount = vi.fn();
const emitIdentityChoiceRequired = vi.fn();
const emitMinorSessionsDisabled = vi.fn();
const emitSessionScopeRefused = vi.fn();
vi.mock('./auth-events', () => ({
  emitSessionScopeRefused: () => emitSessionScopeRefused(),
  emitSessionExpired: () => emitSessionExpired(),
  emitMinorAccount: () => emitMinorAccount(),
  emitIdentityChoiceRequired: () => emitIdentityChoiceRequired(),
  emitMinorSessionsDisabled: () => emitMinorSessionsDisabled(),
}));

import { createApiClient } from './api-client';
import { askGuardianCode, setGuardianCodePrompt, type GuardianCodeAsk } from './guardian-code-prompt';

/** The rejection handler the module installs on the response interceptor. */
function onRejected(): (e: unknown) => Promise<never> {
  createApiClient();
  const call = responseUse.mock.calls.at(-1);
  return call?.[1] as (e: unknown) => Promise<never>;
}

const reject = async (error: unknown) => {
  await expect(onRejected()(error)).rejects.toBe(error);
};

beforeEach(() => {
  vi.clearAllMocks();
  csrfToken = 'the-csrf-token';
});

describe('api-client — response interceptor', () => {
  it('registers a response interceptor at all', () => {
    // There was none, which is the whole reason an expired session polled 401s
    // forever: nothing ever told the app its credentials had stopped working.
    createApiClient();
    expect(responseUse).toHaveBeenCalledTimes(1);
  });

  it('signals a refused minor on 403 MINOR_ACCOUNT, not an expiry (#1095)', async () => {
    await reject({ response: { status: 403, data: { code: 'MINOR_ACCOUNT', error: 'Forbidden' } } });
    expect(emitMinorAccount).toHaveBeenCalledTimes(1);
    expect(emitSessionExpired).not.toHaveBeenCalled();
  });

  it('does not signal a refused minor on another 403', async () => {
    await reject({ response: { status: 403, data: { code: 'FORBIDDEN' } } });
    expect(emitMinorAccount).not.toHaveBeenCalled();
  });

  it('signals expiry on 401 TOKEN_EXPIRED', async () => {
    await reject({ response: { status: 401, data: { code: 'TOKEN_EXPIRED' } } });
    expect(emitSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('signals expiry on 401 NO_ACTIVE_SESSION', async () => {
    await reject({ response: { status: 401, data: { code: 'NO_ACTIVE_SESSION' } } });
    expect(emitSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('does NOT sign the user out on an unrelated 401', async () => {
    // A 401 from a route the user simply may not call must stay an ordinary
    // error. Signing out on any 401 would let one unlucky request end a
    // perfectly good session.
    await reject({ response: { status: 401, data: { error: 'UNAUTHORIZED' } } });
    await reject({ response: { status: 401, data: {} } });
    await reject({ response: { status: 401 } });
    expect(emitSessionExpired).not.toHaveBeenCalled();
  });

  it('signals expiry on a 401 UNAUTHORIZED when we hold a session', async () => {
    // What a dead cookie session actually returns. The old codes never appear
    // on the BFF path, so without this the interceptor would never fire for the
    // very case it exists to catch.
    await reject({ response: { status: 401, data: { code: 'UNAUTHORIZED' } } });
    expect(emitSessionExpired).toHaveBeenCalled();
  });

  it('does NOT sign out an anonymous caller getting the same UNAUTHORIZED', async () => {
    /**
     * A visitor who was never signed in gets the identical code from any
     * authenticated route. Telling them their session expired would be wrong —
     * and worse, `emitSessionExpired` is latched to fire once per page, so
     * spending it here would swallow a REAL expiry later in the same page.
     * Hence the gate lives in the interceptor, not in the handler.
     */
    csrfToken = null;

    await reject({ response: { status: 401, data: { code: 'UNAUTHORIZED' } } });
    expect(emitSessionExpired).not.toHaveBeenCalled();
  });

  it('leaves a 503 alone — an outage is not a logout', async () => {
    // The API answers a Keycloak/Redis outage with 503 on purpose so it does
    // not read as "your session died" (see bff-session's `unknown`).
    await reject({ response: { status: 503, data: { code: 'IDENTITY_PROVIDER_UNAVAILABLE' } } });
    expect(emitSessionExpired).not.toHaveBeenCalled();
  });

  it('ignores non-401 statuses even with an expiry-looking code', async () => {
    await reject({ response: { status: 403, data: { code: 'TOKEN_EXPIRED' } } });
    await reject({ response: { status: 500, data: { code: 'TOKEN_EXPIRED' } } });
    expect(emitSessionExpired).not.toHaveBeenCalled();
  });

  it('survives a transport error with no response at all', async () => {
    await reject(new Error('Network Error'));
    await reject(undefined);
    expect(emitSessionExpired).not.toHaveBeenCalled();
  });

  it('always re-rejects, so callers still see the failure', async () => {
    const err = { response: { status: 401, data: { code: 'TOKEN_EXPIRED' } } };
    await expect(onRejected()(err)).rejects.toBe(err);
  });

  it('passes successful responses through untouched', () => {
    createApiClient();
    const onFulfilled = responseUse.mock.calls.at(-1)?.[0] as (r: unknown) => unknown;
    const res = { status: 200, data: { ok: true } };
    expect(onFulfilled(res)).toBe(res);
  });
});

describe('api-client — a child session (#1111)', () => {
  const challenge = (config: Record<string, unknown>) => ({
    config,
    response: {
      status: 428,
      data: { error: 'GUARDIAN_OTP_REQUIRED', code: 'guardian_otp_required', sent_to: '+91******3210' },
    },
  });
  const WRITE = {
    method: 'patch',
    url: '/api/v1/items/i-1',
    params: undefined,
    data: '{"item_state":{"name":"Asha"}}',
    headers: { 'Content-Type': 'application/json', 'If-Match': '"3"' },
  };

  it('428 opens the dialog and retries once with the header', async () => {
    let ask: GuardianCodeAsk | undefined;
    const off = setGuardianCodePrompt(async (a) => {
      ask = a;
      await a.send('123456');
    });
    clientRequest.mockResolvedValue({ status: 200, data: { ok: true } });

    const result = await onRejected()(challenge(WRITE));

    expect(ask?.sentTo).toBe('+91******3210');
    expect(ask?.reveal).toBe(false);
    expect(clientRequest).toHaveBeenCalledTimes(1);
    const sent = clientRequest.mock.calls[0]![0] as typeof WRITE & { guardianCodeRetry?: boolean };
    // The same request: method, path, query and the body bytes untouched.
    expect(sent.method).toBe(WRITE.method);
    expect(sent.url).toBe(WRITE.url);
    expect(sent.data).toBe(WRITE.data);
    expect(sent.headers).toMatchObject({ 'If-Match': '"3"', 'x-guardian-otp': '123456' });
    expect(sent.guardianCodeRetry).toBe(true);
    expect(result).toEqual({ status: 200, data: { ok: true } });
    off();
  });

  it('a reveal read asks for the code as a reveal and keeps its query', async () => {
    const params = new URLSearchParams({ reveal: 'private_state', item_id: 'i-1' });
    let ask: GuardianCodeAsk | undefined;
    const off = setGuardianCodePrompt(async (a) => {
      ask = a;
      await a.send('654321');
    });
    clientRequest.mockResolvedValue({ status: 200, data: {} });
    await onRejected()(challenge({ method: 'get', url: '/api/v1/items', params, headers: {} }));
    expect(ask?.reveal).toBe(true);
    expect((clientRequest.mock.calls[0]![0] as { params: URLSearchParams }).params).toBe(params);
    off();
  });

  it('a refused code reaches the dialog and is not sent again by itself', async () => {
    const refused = { response: { status: 403, data: { error: 'GUARDIAN_OTP_INVALID' } } };
    clientRequest.mockRejectedValue(refused);
    let caught: unknown;
    const off = setGuardianCodePrompt(async (a) => {
      try {
        await a.send('000000');
      } catch (err) {
        caught = err;
      }
      throw new Error('closed');
    });
    const original = challenge(WRITE);
    await expect(onRejected()(original)).rejects.toBe(original);
    expect(caught).toBe(refused);
    expect(clientRequest).toHaveBeenCalledTimes(1);
    off();
  });

  it.each([
    ['412, saved elsewhere meanwhile', { status: 412, data: { error: 'PRECONDITION_FAILED' } }],
    ['422 with field errors', { status: 422, data: { error: 'INVALID_ITEM_STATE', fields: { name: 'Required' } } }],
  ])('a resend that fails for another reason (%s) closes the dialog and reaches the caller', async (_label, res) => {
    const failure = { config: { ...WRITE, guardianCodeRetry: true }, response: res };
    clientRequest.mockRejectedValue(failure);
    let sent: Promise<void> | undefined;
    const off = setGuardianCodePrompt(async (a) => {
      sent = a.send('123456');
      await sent;
    });
    await expect(onRejected()(challenge(WRITE))).rejects.toBe(failure);
    // `send` resolved, so the dialog closed instead of showing the failure.
    await expect(sent).resolves.toBeUndefined();
    expect(clientRequest).toHaveBeenCalledTimes(1);
    off();
  });

  it.each(['GUARDIAN_OTP_THROTTLED', 'GUARDIAN_OTP_RATE_LIMITED'])('%s keeps the dialog open like a wrong code', async (code) => {
    clientRequest.mockRejectedValue({ response: { status: 429, data: { error: code } } });
    let kept = false;
    const off = setGuardianCodePrompt(async (a) => {
      await a.send('1').catch(() => {
        kept = true;
      });
      throw new Error('closed');
    });
    const original = challenge(WRITE);
    await expect(onRejected()(original)).rejects.toBe(original);
    expect(kept).toBe(true);
    off();
  });

  it('holds a write or a reveal while a guardian code is being asked, so its code is sent only after', async () => {
    let release: () => void = () => undefined;
    const off = setGuardianCodePrompt(() => new Promise<void>((r) => (release = r)));
    createApiClient();
    const onRequest = requestUse.mock.calls.at(-1)![0] as (c: Record<string, unknown>) => Promise<unknown>;
    const asked = askGuardianCode({ reveal: false, send: async () => undefined });

    let wrote = false;
    let revealed = false;
    void onRequest({ method: 'post', url: '/api/v1/actions', headers: {} }).then(() => (wrote = true));
    void onRequest({ method: 'get', url: '/api/v1/items', params: new URLSearchParams({ reveal: 'private_state' }), headers: {} }).then(
      () => (revealed = true),
    );
    // A plain read, and the dialog's own resend, go straight out.
    await onRequest({ method: 'get', url: '/api/v1/items', params: new URLSearchParams({ item_id: 'i' }), headers: {} });
    await onRequest({ method: 'patch', url: '/api/v1/items/i', headers: {}, guardianCodeRetry: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(wrote).toBe(false);
    expect(revealed).toBe(false);

    release();
    await asked;
    await vi.waitFor(() => expect(wrote && revealed).toBe(true));
    off();
  });

  it('never asks again for a request that already carried a code', async () => {
    const prompt = vi.fn();
    const off = setGuardianCodePrompt(prompt);
    await reject(challenge({ ...WRITE, guardianCodeRetry: true }));
    expect(prompt).not.toHaveBeenCalled();
    off();
  });

  it('with no dialog mounted, the 428 is an ordinary error', async () => {
    await reject(challenge(WRITE));
    expect(clientRequest).not.toHaveBeenCalled();
  });

  it('a 428 that is not a guardian challenge is left alone', async () => {
    const prompt = vi.fn();
    const off = setGuardianCodePrompt(prompt);
    await reject({ config: WRITE, response: { status: 428, data: { error: 'PRECONDITION_REQUIRED' } } });
    expect(prompt).not.toHaveBeenCalled();
    off();
  });

  it('409 IDENTITY_CHOICE_REQUIRED sends the person to the chooser', async () => {
    await reject({ response: { status: 409, data: { error: 'IDENTITY_CHOICE_REQUIRED' } } });
    expect(emitIdentityChoiceRequired).toHaveBeenCalledTimes(1);
  });

  it('403 MINOR_SESSIONS_DISABLED on a signed-in browser offers the guardian', async () => {
    await reject({ response: { status: 403, data: { error: 'MINOR_SESSIONS_DISABLED' } } });
    expect(emitMinorSessionsDisabled).toHaveBeenCalledTimes(1);
  });

  it('403 SESSION_SCOPE_NOT_ALLOWED anywhere raises the ask-your-guardian notice, and still rejects', async () => {
    await reject({ response: { status: 403, data: { error: 'SESSION_SCOPE_NOT_ALLOWED', code: 'session_scope_not_allowed' } } });
    expect(emitSessionScopeRefused).toHaveBeenCalledTimes(1);
    expect(emitSessionExpired).not.toHaveBeenCalled();
  });

  it('reads a problem body that carries only the snake_case code (shared readCode)', async () => {
    await reject({ response: { status: 403, data: { code: 'session_scope_not_allowed' } } });
    expect(emitSessionScopeRefused).toHaveBeenCalledTimes(1);
  });

  it('403 MINOR_SESSIONS_DISABLED before any sign-in is left to the sign-up form', async () => {
    csrfToken = null;
    await reject({ response: { status: 403, data: { error: 'MINOR_SESSIONS_DISABLED' } } });
    expect(emitMinorSessionsDisabled).not.toHaveBeenCalled();
  });

  it('401 SESSION_IDENTITY_GONE ends the session', async () => {
    await reject({ response: { status: 401, data: { error: 'SESSION_IDENTITY_GONE', code: 'session_identity_gone' } } });
    expect(emitSessionExpired).toHaveBeenCalledTimes(1);
  });
});
