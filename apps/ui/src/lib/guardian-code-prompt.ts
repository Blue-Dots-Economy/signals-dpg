/**
 * A child signed in as themselves needs the guardian's code for every write
 * and every read that reveals private details (#1111). The API answers the
 * first try with 428 `GUARDIAN_OTP_REQUIRED` and sends the code; the
 * api-client then asks here, and the mounted dialog collects the code.
 *
 * Kept apart from React so the api-client (which has no React context) can
 * ask, the same split as `auth-events.ts`.
 */
export interface GuardianCodeAsk {
  /** Where the code went, masked. */
  sentTo?: string;
  /** A read asking to reveal private details, not a change. */
  reveal: boolean;
  /**
   * Sends the original request again, unchanged, with this code. Rejects with
   * the API's answer (for example 403 `GUARDIAN_OTP_INVALID`) so the dialog
   * can show it; nothing is resent on its own.
   */
  send: (otp: string) => Promise<void>;
}

/** Resolves once `send` succeeded; rejects when the person gives up. */
export type GuardianCodePrompt = (ask: GuardianCodeAsk) => Promise<void>;

let prompt: GuardianCodePrompt | null = null;
/** One dialog at a time: a second challenge waits for the first to finish. */
let queue: Promise<unknown> = Promise.resolve();

export function setGuardianCodePrompt(next: GuardianCodePrompt): () => void {
  prompt = next;
  return () => {
    if (prompt === next) prompt = null;
  };
}

/** Null when no dialog is mounted, so the caller keeps the original error. */
export function askGuardianCode(ask: GuardianCodeAsk): Promise<void> | null {
  const current = prompt;
  if (!current) return null;
  const turn = queue.then(() => current(ask));
  queue = turn.catch(() => undefined);
  return turn;
}
