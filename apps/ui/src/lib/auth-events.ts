/**
 * One-shot "the session is really gone" signal.
 *
 * An emitter because the detector (`api-client.ts`, an axios instance) has no
 * React context, while the reactor (`auth-context.tsx`) owns the `user` state
 * and the QueryClient, which `main.tsx` creates rather than exporting as a
 * module global.
 *
 * Fires once per page lifetime: several queries poll `GET /api/v1/actions`
 * (`use-actions.ts`), so one expiry arrives as a burst of concurrent 401s, and
 * each would otherwise trigger its own logout and navigation. Never reset, since
 * the handler navigates away. The aggregator's client has the same guard
 * (`apps/web/src/services/http.ts`'s `redirecting` flag).
 */

type Handler = () => void;

const handlers = new Set<Handler>();
let fired = false;

/** Subscribes to the session-expired signal; returns an unsubscribe function. */
export function onSessionExpired(handler: Handler): () => void {
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}

/**
 * Announces that the session is unrecoverable. Idempotent for the page
 * lifetime, so any number of concurrent failed requests may call it.
 */
export function emitSessionExpired(): void {
  if (fired) return;
  fired = true;
  for (const handler of handlers) handler();
}

/** Test-only: undo the fire-once latch between cases. */
export function resetSessionExpiredForTests(): void {
  fired = false;
  handlers.clear();
}

const minorHandlers = new Set<Handler>();

/**
 * Subscribes to "the API refused this account because its holder is 18 or
 * under" (`MINOR_ACCOUNT`, #1095). Not an expiry: the page should explain why,
 * not say the session timed out.
 */
export function onMinorAccount(handler: Handler): () => void {
  minorHandlers.add(handler);
  return () => {
    minorHandlers.delete(handler);
  };
}

/** Announces a `MINOR_ACCOUNT` refusal. Handlers must be idempotent. */
export function emitMinorAccount(): void {
  for (const handler of minorHandlers) handler();
}

const identityChoiceHandlers = new Set<Handler>();

/** Subscribes to "choose who is using the app first" (409, #1111). */
export function onIdentityChoiceRequired(handler: Handler): () => void {
  identityChoiceHandlers.add(handler);
  return () => {
    identityChoiceHandlers.delete(handler);
  };
}

/** Announces a 409 `IDENTITY_CHOICE_REQUIRED`. Handlers must be idempotent. */
export function emitIdentityChoiceRequired(): void {
  for (const handler of identityChoiceHandlers) handler();
}

const minorSessionsDisabledHandlers = new Set<Handler>();

/** Subscribes to a child session refused because minor sessions are off. */
export function onMinorSessionsDisabled(handler: Handler): () => void {
  minorSessionsDisabledHandlers.add(handler);
  return () => {
    minorSessionsDisabledHandlers.delete(handler);
  };
}

/** Announces a 403 `MINOR_SESSIONS_DISABLED`. Handlers must be idempotent. */
export function emitMinorSessionsDisabled(): void {
  for (const handler of minorSessionsDisabledHandlers) handler();
}

const sessionScopeRefusedHandlers = new Set<Handler>();

/** Subscribes to a request refused because it is closed to a child's own session. */
export function onSessionScopeRefused(handler: Handler): () => void {
  sessionScopeRefusedHandlers.add(handler);
  return () => {
    sessionScopeRefusedHandlers.delete(handler);
  };
}

/** Announces a 403 `SESSION_SCOPE_NOT_ALLOWED`. Handlers must be idempotent. */
export function emitSessionScopeRefused(): void {
  for (const handler of sessionScopeRefusedHandlers) handler();
}
