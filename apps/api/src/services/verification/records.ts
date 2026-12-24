import { and, desc, eq, inArray, or, type SQL } from 'drizzle-orm';
import { items } from '@dpg/database';
import { compareCodeUnits, hiddenFields } from '@dpg/schemas';
import type { EnabledVerificationSettings } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { item_verification, type VerifiedAttribute } from '@api/db/postgres/schema';
import type { ItemVerificationBlock } from '@dpg/schemas';
import { verificationConfig } from '@/config';
import { getVerificationSettings } from '@/feature_configs';
import { getNetworkConfigById } from '@/network_configs';
import { is_populated } from '@/services/metrics/profile_completion.js';
import { computeVerificationFields, currentFieldHashes } from './hashing.js';
import { fieldStates, reviewFields, type FieldStates } from './field_state.js';

export type VerificationRow = typeof item_verification.$inferSelect;

export type ItemKey = { network: string; domain: string; itemType: string; itemId: string };

export type VerificationBlock = {
  status: 'pending' | 'verified' | 'not_applicable';
  required: string[];
  optional: string[];
  missing_required: string[];
  changed_fields: string[];
  fields_to_check_again: string[];
  /** What the verifier signed that still stands: not due a re-check, shown on the form and filled in. */
  verified_fields: string[];
  verified_by: string | null;
  verified_at: string | null;
  to_sign: { attributes: Record<string, VerifiedAttribute> } | null;
};

/** The partition-pruned match for one profile's row in `items`. */
export function itemKeyMatch(key: ItemKey): SQL | undefined {
  return and(eq(items.item_network, key.network), eq(items.item_domain, key.domain), eq(items.item_type, key.itemType), eq(items.item_id, key.itemId));
}

/** Top-level properties of an item schema, from the network config. */
export async function itemSchemaProperties(key: Omit<ItemKey, 'itemId'>): Promise<Record<string, unknown>> {
  const network = await getNetworkConfigById(key.network);
  const schema = network.domains.find((d) => d.id === key.domain)?.item_schemas[key.itemType];
  const properties = typeof schema === 'object' && schema !== null && 'properties' in schema ? schema.properties : null;
  return typeof properties === 'object' && properties !== null ? Object.fromEntries(Object.entries(properties)) : {};
}

/**
 * The active record and the most recent invalid one for each profile, in one query.
 * Superseded rows are never needed for a profile's current state.
 */
export async function loadVerificationRows(keys: ItemKey[]): Promise<Map<string, { active?: VerificationRow; lastInvalid?: VerificationRow }>> {
  const result = new Map<string, { active?: VerificationRow; lastInvalid?: VerificationRow }>();
  if (keys.length === 0) return result;
  const rows = await db
    .select()
    .from(item_verification)
    .where(
      and(
        inArray(item_verification.itemId, keys.map((k) => k.itemId)),
        or(eq(item_verification.recordStatus, 'active'), eq(item_verification.recordStatus, 'invalid'))
      )
    )
    .orderBy(desc(item_verification.updatedAt));
  for (const row of rows) {
    const entry = result.get(row.itemId) ?? {};
    if (row.recordStatus === 'active' && !entry.active) entry.active = row;
    if (row.recordStatus === 'invalid' && !entry.lastInvalid) entry.lastInvalid = row;
    result.set(row.itemId, entry);
  }
  return result;
}

const NOT_APPLICABLE: VerificationBlock = {
  status: 'not_applicable',
  required: [],
  optional: [],
  missing_required: [],
  changed_fields: [],
  fields_to_check_again: [],
  verified_fields: [],
  verified_by: null,
  verified_at: null,
  to_sign: null,
};

/** Builds a profile's verification block from its decrypted state and its stored records. */
export async function buildVerificationBlock(input: {
  key: ItemKey;
  state: Record<string, unknown>;
  settings: EnabledVerificationSettings | null;
  rows: { active?: VerificationRow; lastInvalid?: VerificationRow } | undefined;
}): Promise<VerificationBlock> {
  const { settings, rows } = input;
  if (!settings || !verificationConfig.hash_key) return NOT_APPLICABLE;
  const properties = await itemSchemaProperties(input.key);
  const hidden = new Set(hiddenFields(properties, input.state));
  const shown = (fields: readonly string[]) => fields.filter((field) => !hidden.has(field)).sort(compareCodeUnits);
  const fields = computeVerificationFields({
    state: input.state,
    properties,
    fields: settings.fields,
    key: verificationConfig.hash_key,
    normalisationVersion: verificationConfig.normalisation_version,
  });
  const active = rows?.active;
  const changed = rows?.lastInvalid?.statusReason === 'edited' ? rows.lastInvalid.changedFields : [];
  return {
    status: active ? 'verified' : 'pending',
    required: shown(settings.fields.required),
    optional: shown(settings.fields.optional),
    missing_required: [...fields.missingRequired].sort(compareCodeUnits),
    changed_fields: active ? [] : shown(changed),
    fields_to_check_again: shown(active?.fieldsToCheckAgain ?? []),
    verified_fields: active ? signedFields(active, input.state, shown) : [],
    verified_by: active?.verifiedBy ?? null,
    verified_at: active?.signatureCheckedAt?.toISOString() ?? null,
    to_sign: fields.missingRequired.length > 0 ? null : { attributes: fields.attributes },
  };
}

/**
 * The fields of the active record's signature, less any due a re-check, hidden
 * or now empty. Taken from the record, not the current settings, so a field
 * added to the settings later is never shown as verified.
 */
function signedFields(
  active: VerificationRow,
  state: Record<string, unknown>,
  shown: (fields: readonly string[]) => string[],
): string[] {
  const recheck = new Set(active.fieldsToCheckAgain);
  return shown(Object.keys(active.attributes)).filter((field) => !recheck.has(field) && is_populated(state[field]));
}

/** Verification settings for a profile's domain, or `null` when verification is off there. */
export function settingsFor(key: Pick<ItemKey, 'network' | 'domain'>): Promise<EnabledVerificationSettings | null> {
  return getVerificationSettings(key.network, key.domain);
}

/** The current (`pending` or `active`) verification row of each profile, in one query. */
export async function loadCurrentRows(itemIds: string[]): Promise<Map<string, VerificationRow>> {
  if (itemIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(item_verification)
    .where(and(inArray(item_verification.itemId, itemIds), inArray(item_verification.recordStatus, ['pending', 'active'])));
  return new Map(rows.map((row) => [row.itemId, row]));
}

/** The status, signer and signing time of a profile's current row, read without its values. */
export function verificationSummary(
  settings: EnabledVerificationSettings | null,
  row: VerificationRow | undefined,
): Pick<ItemVerificationBlock, 'status' | 'verified_by' | 'verified_at'> {
  if (!settings || !verificationConfig.hash_key) return { status: 'not_applicable', verified_by: null, verified_at: null };
  return row?.recordStatus === 'active'
    ? { status: 'verified', verified_by: row.verifiedBy, verified_at: row.issuedAt?.toISOString() ?? null }
    : { status: 'pending', verified_by: null, verified_at: null };
}

const byState = (states: FieldStates, test: (s: FieldStates[string]) => boolean) =>
  Object.keys(states)
    .filter((field) => {
      const s = states[field];
      return s !== undefined && test(s);
    })
    .sort(compareCodeUnits);

/** A profile's full verification block, from its decrypted state and its current row. */
export async function buildItemVerificationBlock(input: {
  key: ItemKey;
  state: Record<string, unknown>;
  settings: EnabledVerificationSettings | null;
  row: VerificationRow | undefined;
}): Promise<ItemVerificationBlock> {
  const { settings, row } = input;
  const summary = verificationSummary(settings, row);
  const hashKey = verificationConfig.hash_key;
  if (!settings || !hashKey) {
    return { ...NOT_APPLICABLE, ...summary, fields: {}, current: {}, needs_review: false, pending_recheck: [] };
  }
  const properties = await itemSchemaProperties(input.key);
  const hidden = new Set(hiddenFields(properties, input.state));
  const current = currentFieldHashes({
    state: input.state,
    properties,
    fields: settings.fields,
    key: hashKey,
    normalisationVersion: row?.normalisationVersion ?? verificationConfig.normalisation_version,
  });
  const attributes = row?.attributes ?? {};
  const fields = fieldStates({ fields: settings.fields, hidden, filled: new Set(Object.keys(current)), attributes });
  const shown = (list: readonly string[]) => list.filter((field) => !hidden.has(field)).sort(compareCodeUnits);
  const verified = summary.status === 'verified';
  const missingRequired = byState(fields, (s) => s.required && s.state === 'not_added');
  return {
    ...summary,
    required: shown(settings.fields.required),
    optional: shown(settings.fields.optional),
    missing_required: missingRequired,
    changed_fields: byState(fields, (s) => s.required && s.state === 'check_again'),
    fields_to_check_again: byState(fields, (s) => (!s.required && s.state === 'check_again') || (verified && s.state === 'not_checked')),
    verified_fields: byState(fields, (s) => s.state === 'verified'),
    to_sign: missingRequired.length > 0 ? null : { attributes: current },
    fields,
    current,
    needs_review: row ? row.needsReview : reviewFields(fields).length > 0,
    pending_recheck: byState(fields, (s) => s.state === 'check_again'),
  };
}
