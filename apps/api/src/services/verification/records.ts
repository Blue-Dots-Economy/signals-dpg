import { and, eq, inArray, type SQL } from 'drizzle-orm';
import { items } from '@dpg/database';
import { compareCodeUnits, hiddenFields } from '@dpg/schemas';
import type { EnabledVerificationSettings } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { item_verification } from '@api/db/postgres/schema';
import type { ItemVerificationBlock } from '@dpg/schemas';
import { verificationConfig } from '@/config';
import { getVerificationSettings } from '@/feature_configs';
import { getNetworkConfigById } from '@/network_configs';
import { currentFieldHashes } from './hashing.js';
import { fieldStates, reviewFields, type FieldStates } from './field_state.js';

export type VerificationRow = typeof item_verification.$inferSelect;

export type ItemKey = { network: string; domain: string; itemType: string; itemId: string };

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

const NOT_APPLICABLE: Omit<ItemVerificationBlock, 'fields' | 'current' | 'needs_review' | 'pending_recheck'> = {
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
