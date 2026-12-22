import { endBffSession } from './bff-session';

/**
 * The page shown when the API refuses an account whose stored age is a
 * minor's (`MINOR_ACCOUNT`). It needs no session, so it stays on screen after
 * the client forgets the one the API ended.
 */
export const MINOR_ACCOUNT_PATH = '/auth/minor';

/** The sign-in screen with sign-up open, for someone aged 18 or under (#1111). */
/**
 * Where a signed-in child session lands once minor sessions are turned off
 * (403 `MINOR_SESSIONS_DISABLED` on every route, `/auth/me` included). It
 * needs no session, so the failing `/auth/me` cannot move it on.
 */
export const MINOR_SESSIONS_OFF_PATH = '/auth/minor-sessions-off';

/**
 * Sends the browser to that notice. `window.location`, because the caller
 * (the auth provider) sits outside the router. Nothing on the notice page
 * sends it anywhere else, so there is no loop through the chooser or login.
 */
export function showMinorSessionsOff(): void {
  if (window.location.pathname === MINOR_SESSIONS_OFF_PATH) return;
  window.location.href = MINOR_SESSIONS_OFF_PATH;
}

export const MINOR_SIGNUP_LOGIN_PATH = '/auth/login?signup=minor';

const MINOR_SIGNUP_KEY = 'openMinorSignup';

/**
 * Remembers, for this tab, to open sign-up when the sign-in screen next shows.
 * Ending the single sign-on session returns through Keycloak to
 * `/auth/login` with no query, so the request has to survive the trip.
 */
function requestMinorSignup(): void {
  try {
    sessionStorage.setItem(MINOR_SIGNUP_KEY, '1');
  } catch {
    // Storage unavailable: the sign-in screen opens on its usual choice.
  }
}

/** Whether sign-up was asked for, forgetting the request. */
export function takeMinorSignupRequest(): boolean {
  try {
    const asked = sessionStorage.getItem(MINOR_SIGNUP_KEY) === '1';
    sessionStorage.removeItem(MINOR_SIGNUP_KEY);
    return asked;
  } catch {
    return false;
  }
}

/**
 * Someone aged 18 or under is signed in on an account of their own, which they
 * cannot keep. They sign up again as themselves with a parent or guardian
 * (minor sign-up), so the current sign-in ends first, including at Keycloak:
 * otherwise the next sign-in would carry straight on as this account.
 */
export async function leaveForMinorSignup(navigate: (to: string, opts: { replace: boolean }) => void): Promise<void> {
  requestMinorSignup();
  await leaveForSignIn(navigate, MINOR_SIGNUP_LOGIN_PATH);
}

/**
 * Where minor sign-up is off: ends the sign-in, including at Keycloak, so a
 * parent or guardian can sign in with their own phone or email.
 */
export async function leaveForGuardianSignIn(navigate: (to: string, opts: { replace: boolean }) => void): Promise<void> {
  await leaveForSignIn(navigate, '/auth/login');
}

async function leaveForSignIn(
  navigate: (to: string, opts: { replace: boolean }) => void,
  fallback: string,
): Promise<void> {
  try {
    // Navigates to Keycloak's end-session page itself when it can.
    if (await endBffSession()) return;
  } catch {
    // Fall through to the sign-in screen.
  }
  navigate(fallback, { replace: true });
}
