import { createHmac } from 'node:crypto';
import { compareCodeUnits, hiddenFields, normalizeE164Phone } from '@dpg/schemas';
import type { EnabledVerificationSettings } from '@dpg/schemas';
import type { VerifiedAttribute } from '@api/db/postgres/schema';
import { is_populated } from '@/services/metrics/profile_completion.js';

const PHONE_PATTERN = String.raw`^\+[1-9][0-9]{9,14}$`;

type FieldSchema = Record<string, unknown>;

function asFieldSchema(value: unknown): FieldSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => compareCodeUnits(a, b));
    const members = entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v));
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

function normaliseText(value: string, schema: FieldSchema): string {
  if (Array.isArray(schema.enum)) return value;
  if (schema.pattern === PHONE_PATTERN) return (normalizeE164Phone(value) ?? value).replace(/\D/g, '');
  if (schema.format === 'email') return value.trim().toLowerCase();
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Normalises one field's value with rules version 1: formatting only, never meaning.
 *
 * @throws Error for a rules version this build does not know.
 */
export function normaliseValue(value: unknown, fieldSchema: unknown, version: number): string {
  if (version !== 1) throw new Error(`unknown normalisation version ${version}`);
  const schema = asFieldSchema(fieldSchema);
  if (typeof value === 'string') return normaliseText(value, schema);
  if (Array.isArray(value)) {
    const itemSchema = asFieldSchema(schema.items);
    return canonicalJson(
      value.map((v) => (typeof v === 'string' ? normaliseText(v, itemSchema) : canonicalJson(v))).sort(compareCodeUnits)
    );
  }
  return canonicalJson(value);
}

/** Keyed HMAC-SHA256 of one field's normalised value, as hex. */
export function hashField(field: string, normalised: string, key: string): string {
  return createHmac('sha256', Buffer.from(key, 'base64')).update(`${field}\n${normalised}`).digest('hex');
}

export type VerificationFieldState = {
  /** Required fields that are visible and empty; non-empty means the profile can't be verified. */
  missingRequired: string[];
  /** One entry per field to sign: every visible required field and every visible, filled optional one. */
  attributes: Record<string, VerifiedAttribute>;
};

/** Keyed hashes of every visible, filled field in `fields`, each with whether it is required. */
export function currentFieldHashes(input: {
  state: Record<string, unknown>;
  properties: Record<string, unknown>;
  fields: EnabledVerificationSettings['fields'];
  key: string;
  normalisationVersion: number;
}): Record<string, VerifiedAttribute> {
  const hidden = new Set(hiddenFields(input.properties, input.state));
  const out: Record<string, VerifiedAttribute> = {};
  const add = (field: string, required: boolean) => {
    if (hidden.has(field) || !is_populated(input.state[field])) return;
    const normalised = normaliseValue(input.state[field], input.properties[field], input.normalisationVersion);
    out[field] = { hash: hashField(field, normalised, input.key), required };
  };
  for (const field of input.fields.required) add(field, true);
  for (const field of input.fields.optional) add(field, false);
  return out;
}

/**
 * Works out what a profile's verification would sign right now. Fields hidden by
 * `x-show-if` are skipped: never required, never signed, even with a stored value.
 */
export function computeVerificationFields(input: {
  state: Record<string, unknown>;
  properties: Record<string, unknown>;
  fields: EnabledVerificationSettings['fields'];
  key: string;
  normalisationVersion: number;
}): VerificationFieldState {
  const hidden = new Set(hiddenFields(input.properties, input.state));
  const attributes = currentFieldHashes(input);
  const missingRequired = input.fields.required.filter((field) => !hidden.has(field) && !(field in attributes));
  return { missingRequired, attributes: missingRequired.length > 0 ? {} : attributes };
}
