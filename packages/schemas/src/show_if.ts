import { compareCodeUnits } from './compare_code_units';

/** The `x-show-if` keyword: control field name → values that reveal the dependent field. */
export type ShowIfRule = Record<string, unknown[]>;

function readShowIf(fieldSchema: unknown): ShowIfRule | null {
  if (typeof fieldSchema !== 'object' || fieldSchema === null || !('x-show-if' in fieldSchema)) return null;
  const rule = fieldSchema['x-show-if'];
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) return null;
  return Object.fromEntries(Object.entries(rule).map(([control, allowed]) => [control, Array.isArray(allowed) ? allowed : []]));
}

/**
 * True when a field's `x-show-if` is satisfied by `state`: every control must match,
 * and a multi-select control matches when any selected value is allowed.
 * A field without `x-show-if` is always visible.
 */
export function isFieldVisible(fieldSchema: unknown, state: Record<string, unknown>): boolean {
  const rule = readShowIf(fieldSchema);
  if (!rule) return true;
  return Object.entries(rule).every(([control, allowed]) => {
    const value = state[control];
    if (Array.isArray(value)) return value.some((v) => allowed.includes(v));
    if (value === undefined || value === null || value === '') return false;
    return allowed.includes(value);
  });
}

/**
 * Names of the top-level properties hidden by `x-show-if` for `state`, sorted.
 * Hiding a control also hides its dependents, so this iterates to a fixpoint.
 */
export function hiddenFields(properties: Record<string, unknown>, state: Record<string, unknown>): string[] {
  const names = Object.keys(properties);
  let hidden = new Set<string>();
  for (;;) {
    const working = { ...state };
    for (const name of hidden) delete working[name];
    const next = new Set(names.filter((name) => !isFieldVisible(properties[name], working)));
    if (next.size === hidden.size && [...next].every((n) => hidden.has(n))) break;
    hidden = next;
  }
  return [...hidden].sort(compareCodeUnits);
}
