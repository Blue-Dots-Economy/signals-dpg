/**
 * One-shot handoff of a child's birth year from the signup form to the
 * profile form. A child who starts signing up is told a parent or guardian
 * must sign in; the year they picked is kept here so that, once the guardian
 * signs in on this device, the profile form opens on "my child" with the year
 * filled in.
 *
 * Kept apart from `pending-signup-extras`: that age is written to the signed-in
 * account, and the account here is the guardian's, not the child's.
 *
 * Read-once, so it never leaks into a later profile.
 */

const STORAGE_KEY = 'pendingChildBirthYear';

export function setPendingChildBirthYear(birthYear: number): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(birthYear));
  } catch {
    // Storage unavailable: the guardian picks the year again on the form.
  }
}

/** Read and clear. Null when nothing was parked or the value is unusable. */
export function takePendingChildBirthYear(): number | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    localStorage.removeItem(STORAGE_KEY);
    const year = Number(raw);
    return Number.isInteger(year) ? year : null;
  } catch {
    return null;
  }
}

