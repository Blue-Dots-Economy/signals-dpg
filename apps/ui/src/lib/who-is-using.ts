/** The "Who is using the app?" chooser's route. */
export const WHO_IS_USING_PATH = '/auth/who';

const SHARED_KEY = 'sharedSignIn';

/**
 * Remembers, for this tab, that the sign-in has several people on it, so the
 * menu offers "Switch person" without asking the API on every page.
 * `sessionStorage`: a shared device's next tab does not inherit it.
 */
export function markSharedSignIn(): void {
  try {
    sessionStorage.setItem(SHARED_KEY, '1');
  } catch {
    // Storage unavailable: the menu just does not offer the switch.
  }
}

export function isSharedSignIn(): boolean {
  try {
    return sessionStorage.getItem(SHARED_KEY) === '1';
  } catch {
    return false;
  }
}

export function clearSharedSignIn(): void {
  try {
    sessionStorage.removeItem(SHARED_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** The chooser URL that lands back on `returnTo` once someone is chosen. */
export function whoIsUsingUrl(returnTo: string, reason?: 'minor_sessions_disabled'): string {
  const params = new URLSearchParams({ redirect: returnTo });
  if (reason) params.set('reason', reason);
  return `${WHO_IS_USING_PATH}?${params.toString()}`;
}
