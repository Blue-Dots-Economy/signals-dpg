import { allowed_origins } from '@dpg/config';
import { putValue, takeValue } from '@/utils/one_time_store';

/**
 * The origins a browser may legitimately reach this API from.
 *
 * Seeded with the env allowlist and replaced at boot with the merged list CORS
 * enforces (`app.ts` adds the per-domain instance URLs from network config).
 * The env list alone would reject a portal whose origin comes from network
 * config and send that browser to a host with no UI after login.
 */
let browserOrigins: readonly string[] = allowed_origins;

export function setBrowserAllowedOrigins(origins: readonly string[]): void {
  browserOrigins = origins;
}

/**
 * The in-flight half of a login: what the callback needs to finish a flow the
 * `/login` redirect started.
 *
 * Held server-side keyed by `state`, so the PKCE verifier never reaches the
 * browser. Single-use: `consumeFlowState` deletes as it reads, so a replayed
 * callback is rejected.
 */

const FLOW_PREFIX = 'oidcflow:';
/**
 * Matches Keycloak's login timeout (30 minutes by default), so a sign-in that
 * Keycloak still accepts is not refused here. The flow cookie lasts as long.
 */
export const FLOW_TTL_SECONDS = 30 * 60;

export interface OidcFlowState {
  verifier: string;
  nonce: string;
  /** Path within the app to return to. Validated before use — see `safeReturnTo`. */
  returnTo: string;
  /**
   * Opaque marker the UI uses to resume a consent the user was mid-way through
   * when login interrupted it. Carried through the flow back to the callback page.
   */
  consentAttempt?: string;
  redirectUri: string;
  /** Browser origin to hand the user back to. See `safeAppOrigin`. */
  appOrigin: string;
  /**
   * The browser cookie of the browser that started the flow, so a request can
   * prove the flow is its own. Optional: flows saved before it existed.
   */
  browser?: string;
  /**
   * Present only for a partner-portal SSO login. `handle` keys the verified
   * partner identity the callback reads back (`services/auth/sso/sso_store`),
   * which is what lets it create the draft profile without asking Keycloak to
   * carry partner data in its tokens.
   */
  sso?: { provider: string; handle: string };
}

/** `state` is a credential for this flow; the store hashes it into the key. */
export async function saveFlowState(
  state: string,
  data: OidcFlowState
): Promise<void> {
  await putValue(FLOW_PREFIX, state, data, FLOW_TTL_SECONDS);
}

/** Reads and deletes in one step: a `state` is good for exactly one callback. */
export async function consumeFlowState(
  state: string
): Promise<OidcFlowState | null> {
  return takeValue<OidcFlowState>(FLOW_PREFIX, state);
}

/**
 * Constrains `returnTo` to a path on this origin.
 *
 * The value arrives as a query parameter on `/login`; without this check the
 * login is an open redirect. Anything not starting with a single `/` is
 * discarded, including protocol-relative `//host`.
 */
export function safeReturnTo(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  if (!raw.startsWith('/')) return fallback;
  if (raw.startsWith('//')) return fallback;
  // The WHATWG URL parser treats a backslash as a path separator, so
  // `/\evil.test` resolves off-origin despite the checks above.
  if (raw.includes('\\')) return fallback;
  return raw;
}

/**
 * Constrains the caller-supplied app origin to one this instance already serves
 * a browser at.
 *
 * The UI and API may be on different origins, so the origin comes from the
 * request, and unchecked it would be an open redirect. Checked against the
 * CORS allowlist (`setBrowserAllowedOrigins`), so the browser can only be sent
 * to origins it may call from.
 */
export function safeAppOrigin(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  return browserOrigins.includes(raw) ? raw : fallback;
}
