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
  /** The signed-in guardian signs off their child's profile (signals-dpg#1061). */
  signOff?: boolean;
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
/** Challenges open or waiting. */
let pending = 0;

export function setGuardianCodePrompt(next: GuardianCodePrompt): () => void {
  prompt = next;
  return () => {
    if (prompt === next) prompt = null;
  };
}

/** Null when no dialog is mounted, so the caller keeps the original error. */
export function askGuardianCode(ask: GuardianCodeAsk): Promise<void> | null {
  if (!prompt) return null;
  pending += 1;
  const turn = queue.then(() => {
    // Read at its turn: a host that went away meanwhile cannot answer, and
    // the request must fail rather than wait forever.
    const current = prompt;
    if (!current) throw new Error('No guardian code dialog is mounted.');
    return current(ask);
  });
  queue = turn
    .finally(() => {
      pending -= 1;
    })
    .catch(() => undefined);
  return turn;
}

/**
 * Resolves once no challenge is open or waiting. A request that may need a
 * code waits here, so the API sends its code only after the guardian has
 * answered the one before, and two codes never arrive at once.
 */
export async function guardianCodeIdle(): Promise<void> {
  while (pending > 0) await queue;
}
