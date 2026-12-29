import { compareCodeUnits } from '@dpg/schemas';
import type { EnabledVerificationSettings } from '@dpg/schemas';
import type { FieldEntry, VerifiedAttribute } from '@api/db/postgres/schema';

export type FieldState = 'verified' | 'check_again' | 'not_checked' | 'not_added';

export type FieldStates = Record<string, { state: FieldState; required: boolean }>;

export type Attributes = Record<string, FieldEntry>;

export type SaveError = {
  ok: false;
  status: 400 | 409 | 422;
  error: 'INVALID_REQUEST' | 'DETAILS_CHANGED' | 'MISSING_VALUE';
  message: string;
  changed_fields?: string[];
};

export type SavePlan =
  | SaveError
  | { ok: true; attributes: Attributes; dirty: boolean; changed: boolean; verified: boolean; reviewFields: string[]; signedAttributes: Record<string, VerifiedAttribute> };

export type EditPlan = { attributes: Attributes; dirty: boolean; requiredLost: boolean };

/** Whether an entry still stands; one with no `valid` flag was written by v1 and stands. */
function stands(entry: FieldEntry): boolean {
  return entry.valid !== false;
}

function stateOf(entry: FieldEntry | undefined, filled: boolean): FieldState {
  if (entry) return stands(entry) ? 'verified' : 'check_again';
  return filled ? 'not_checked' : 'not_added';
}

/** Each visible verification field's state, from its stored entry and whether it is filled. */
export function fieldStates(input: {
  fields: EnabledVerificationSettings['fields'];
  hidden: ReadonlySet<string>;
  filled: ReadonlySet<string>;
  attributes: Attributes;
}): FieldStates {
  const out: FieldStates = {};
  const add = (field: string, required: boolean) => {
    if (input.hidden.has(field)) return;
    const entry = input.attributes[field];
    out[field] = { state: stateOf(entry, input.filled.has(field)), required };
  };
  for (const field of input.fields.required) add(field, true);
  for (const field of input.fields.optional) add(field, false);
  return out;
}

/** Fields that leave the coordinator something to check, sorted. */
export function reviewFields(states: FieldStates): string[] {
  return Object.entries(states)
    .filter(([, s]) => s.state === 'not_checked' || s.state === 'check_again')
    .map(([field]) => field)
    .sort(compareCodeUnits);
}

/** Names of the fields whose entry still stands, sorted. */
export function verifiedFields(attributes: Attributes): string[] {
  return Object.keys(attributes)
    .filter((field) => {
      const entry = attributes[field];
      return entry !== undefined && stands(entry);
    })
    .sort(compareCodeUnits);
}

/** The signed shape of every entry that still stands. */
export function signedAttributesOf(attributes: Attributes): Record<string, VerifiedAttribute> {
  const out: Record<string, VerifiedAttribute> = {};
  for (const field of verifiedFields(attributes)) {
    const entry = attributes[field];
    if (entry) out[field] = { hash: entry.hash, required: entry.required };
  }
  return out;
}

/** Fields whose signed entry differs between two signed maps, sorted. */
export function diffSigned(a: Record<string, VerifiedAttribute>, b: Record<string, VerifiedAttribute>): string[] {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].filter((n) => a[n]?.hash !== b[n]?.hash || a[n]?.required !== b[n]?.required).sort(compareCodeUnits);
}

/** Applies a coordinator's ticks and revokes, keeping only entries of shown, filled fields with today's `required`; with neither list every filled field is ticked, as in v1. */
export function planSave(input: {
  fields: EnabledVerificationSettings['fields'];
  hidden: ReadonlySet<string>;
  current: Record<string, VerifiedAttribute>;
  attributes: Attributes;
  verify: Record<string, string> | undefined;
  revoke: string[] | undefined;
  actingOrgId: string;
  now: string;
}): SavePlan {
  const legacy = input.verify === undefined && input.revoke === undefined;
  const verify = legacy
    ? Object.fromEntries(Object.entries(input.current).map(([field, a]) => [field, a.hash]))
    : (input.verify ?? {});
  const revoke = input.revoke ?? [];
  const filled = new Set(Object.keys(input.current));
  const before = fieldStates({ fields: input.fields, hidden: input.hidden, filled, attributes: input.attributes });

  const invalid = [...Object.keys(verify), ...revoke].filter((field) => !(field in before));
  if (invalid.length > 0 || revoke.some((field) => field in verify)) {
    return { ok: false, status: 400, error: 'INVALID_REQUEST', message: 'a field is in both lists, or is not a verification field of this profile' };
  }
  const empty = Object.keys(verify).filter((field) => before[field]?.state === 'not_added');
  if (empty.length > 0) {
    empty.sort(compareCodeUnits);
    return { ok: false, status: 422, error: 'MISSING_VALUE', message: 'a field to verify has no value', changed_fields: empty };
  }
  const moved = Object.entries(verify)
    .filter(([field, hash]) => input.current[field]?.hash !== hash)
    .map(([field]) => field);
  if (moved.length > 0) {
    moved.sort(compareCodeUnits);
    return { ok: false, status: 409, error: 'DETAILS_CHANGED', message: 'the profile changed after it was read', changed_fields: moved };
  }

  const next: Attributes = {};
  let dirty = false;
  for (const [field, entry] of Object.entries(input.attributes)) {
    const now = input.current[field];
    if (revoke.includes(field) || !now) {
      dirty = true;
      continue;
    }
    next[field] = entry.required === now.required ? entry : { ...entry, required: now.required };
    dirty ||= entry.required !== now.required;
  }
  for (const [field, hash] of Object.entries(verify)) {
    const entry = next[field];
    if (entry && stands(entry) && entry.hash === hash) continue;
    next[field] = { hash, required: input.current[field]?.required ?? false, valid: true, verified_by: input.actingOrgId, verified_at: input.now };
    dirty = true;
  }

  const after = fieldStates({ fields: input.fields, hidden: input.hidden, filled, attributes: next });
  return {
    ok: true,
    attributes: next,
    dirty,
    changed: standingHashes(input.attributes, input.current) !== standingHashes(next, input.current),
    verified: Object.values(after).every((s) => !s.required || s.state === 'verified'),
    reviewFields: reviewFields(after),
    signedAttributes: signedAttributesOf(next),
  };
}

function standingHashes(attributes: Attributes, current: Record<string, VerifiedAttribute>): string {
  return verifiedFields(attributes)
    .filter((field) => field in current)
    .map((field) => `${field}:${attributes[field]?.hash ?? ''}`)
    .join('\n');
}

/** Applies a participant's save to the stored entries: an edited field stops standing, a cleared or hidden one loses its entry. */
export function planEdit(input: {
  attributes: Attributes;
  touched: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  filled: ReadonlySet<string>;
  hashOf: (field: string) => string;
}): EditPlan {
  const next: Attributes = {};
  let dirty = false;
  let requiredLost = false;
  for (const [field, entry] of Object.entries(input.attributes)) {
    const touched = input.touched.has(field);
    if (input.hidden.has(field)) {
      dirty = true;
      continue;
    }
    if (touched && !input.filled.has(field)) {
      dirty = true;
      requiredLost ||= stands(entry) && entry.required;
      continue;
    }
    if (touched && stands(entry) && input.hashOf(field) !== entry.hash) {
      next[field] = { ...entry, valid: false };
      dirty = true;
      requiredLost ||= entry.required;
      continue;
    }
    next[field] = entry;
  }
  return { attributes: next, dirty, requiredLost };
}
