/**
 * One-shot handoff of a child's birth year from the signup form to the
 * profile form. A child who starts signing up is told a parent or guardian
 * must sign in; the year they picked is kept here so that, once the guardian
 * signs in in this tab, the profile form opens on "my child" with the year
 * filled in.
 *
 * Kept apart from `pending-signup-extras`: that age is written to the signed-in
 * account, and the account here is the guardian's, not the child's.
 *
 * `sessionStorage`, not `localStorage`: it survives the same-tab sign-in
 * redirect but not the tab, so on a shared device the next person does not
 * inherit it. Read once, and cleared on sign-out.
 */

const STORAGE_KEY = 'pendingChildBirthYear';

/**
 * `forChild`: the name a child gave at minor sign-up (#1111). The year is then
 * theirs only: it is offered to that child's own session (whose label is that
 * name), never to the account holder or a sibling on the same sign-in. The
 * identity id does not exist yet when the year is parked. Without it, the
 * year is the guardian's, for a profile they create for a child.
 */
export function setPendingChildBirthYear(birthYear: number, forChild?: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, forChild ? JSON.stringify({ year: birthYear, for: forChild }) : String(birthYear));
  } catch {
    // Storage unavailable: the guardian picks the year again on the form.
  }
}

/**
 * Read and clear. `child`: the signed-in child's label, in a child's own
 * session. Null when nothing was parked for this person (left for them), or
 * the value is unusable.
 */
export function takePendingChildBirthYear(child?: string): number | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const parked = parse(raw);
    if (parked.for !== child) return null;
    sessionStorage.removeItem(STORAGE_KEY);
    return parked.year;
  } catch {
    return null;
  }
}

export function clearPendingChildBirthYear(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}

function parse(raw: string): { year: number | null; for: string | undefined } {
  if (raw.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value === 'object' && value !== null && 'year' in value && 'for' in value) {
        const { year, for: child } = value;
        return {
          year: typeof year === 'number' && Number.isInteger(year) ? year : null,
          for: typeof child === 'string' ? child : undefined,
        };
      }
    } catch {
      // Unusable: dropped as the account holder's.
    }
    return { year: null, for: undefined };
  }
  const year = Number(raw);
  return { year: Number.isInteger(year) ? year : null, for: undefined };
}
