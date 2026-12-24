import type { RJSFSchema } from '@rjsf/utils';

import { isFieldVisible } from '@dpg/schemas/show_if';

export { isFieldVisible };

type FieldSchema = Record<string, unknown>;

export interface ResolveResult {
  /** Schema with hidden properties removed from `properties` and `required`. */
  schema: RJSFSchema;
  /** formData with hidden fields' values cleared. */
  formData: Record<string, unknown>;
  /** Names of the hidden properties (sorted). */
  hidden: string[];
}

/**
 * Prune fields hidden by `x-show-if` from a schema (top-level `properties` +
 * `required`) and clear their values from formData. Chain-aware: iterates to a
 * fixpoint so hiding a control also hides (and clears) its dependents.
 *
 * Pure; never mutates its inputs. Top-level properties only. Warns in dev when
 * an `x-show-if` references a control field that does not exist.
 */
export function resolveVisibleSchema(
  schema: RJSFSchema,
  formData: Record<string, unknown>,
): ResolveResult {
  const allProps = (schema.properties ?? {}) as Record<string, FieldSchema>;
  const propNames = Object.keys(allProps);

  if (import.meta.env?.DEV) {
    for (const [name, prop] of Object.entries(allProps)) {
      const rule = prop?.['x-show-if'];
      if (rule && typeof rule === 'object') {
        for (const control of Object.keys(rule)) {
          if (!(control in allProps)) {
            console.warn(
              `[x-show-if] field "${name}" references unknown control field "${control}"`,
            );
          }
        }
      }
    }
  }

  // Fixpoint. Clearing a value can only hide more fields (never reveal one), so
  // the hidden set grows monotonically and converges in at most propNames steps.
  let hidden = new Set<string>();
  let working: Record<string, unknown> = { ...formData };
  for (;;) {
    const next = new Set<string>();
    for (const name of propNames) {
      if (!isFieldVisible(allProps[name], working)) next.add(name);
    }
    const stable = next.size === hidden.size && [...next].every((n) => hidden.has(n));
    if (stable) break;
    hidden = next;
    working = { ...formData };
    for (const name of hidden) delete working[name];
  }

  const prunedProps: Record<string, unknown> = {};
  for (const name of propNames) {
    if (!hidden.has(name)) prunedProps[name] = allProps[name];
  }
  const prunedSchema: RJSFSchema = { ...schema, properties: prunedProps as RJSFSchema['properties'] };
  if (Array.isArray(schema.required)) {
    prunedSchema.required = (schema.required as string[]).filter((r) => !hidden.has(r));
  }

  // Code-point ordering, not localeCompare: `hidden` keys the RJSF schema
  // caches, so it must not depend on the runtime locale.
  const sortedHidden = [...hidden].sort((a, b) => {
    if (a < b) return -1;
    return a > b ? 1 : 0;
  });

  return { schema: prunedSchema, formData: working, hidden: sortedHidden };
}
