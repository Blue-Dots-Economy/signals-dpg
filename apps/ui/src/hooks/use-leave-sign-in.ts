import { useState } from 'react';

/**
 * Runs a sign-out-and-leave (`lib/minor-account.ts`) and keeps whether it did
 * not finish, so the screen can say so and offer the same button again.
 */
export function useLeaveSignIn(leave: () => Promise<boolean>): {
  run: () => void;
  busy: boolean;
  failed: boolean;
} {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = () => {
    setBusy(true);
    setFailed(false);
    void leave().then((ok) => {
      setBusy(false);
      setFailed(!ok);
    });
  };
  return { run, busy, failed };
}
