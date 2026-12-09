import { and, eq, sql } from 'drizzle-orm';
import { items } from '@dpg/database';
import { item_verification } from '@api/db/postgres/schema';
import { verificationConfig } from '@/config';
import type { DbOrTx } from '@/services/db_types';
import { computeVerificationFields } from './hashing.js';
import { itemSchemaProperties, settingsFor, type ItemKey } from './records.js';

export type EditCheckResult = 'none' | 'invalidated' | 'flagged';

/**
 * Compares a saved profile with its active verification record, inside the save's
 * transaction. A changed, emptied or hidden required field invalidates the record and
 * sets the profile back to pending. A changed optional field, or a verification field
 * not in the record that now has a value, is added to `fields_to_check_again`.
 */
export async function applyVerificationEditCheck(tx: DbOrTx, key: ItemKey, state: Record<string, unknown>): Promise<EditCheckResult> {
  const settings = await settingsFor(key);
  const hashKey = verificationConfig.hash_key;
  if (!settings || !hashKey) return 'none';
  const [active] = await tx
    .select()
    .from(item_verification)
    .where(and(eq(item_verification.itemId, key.itemId), eq(item_verification.recordStatus, 'active')))
    .limit(1);
  if (!active) return 'none';

  const current = computeVerificationFields({
    state,
    properties: await itemSchemaProperties(key),
    settings: { ...settings, fields: { required: [], optional: [...settings.fields.required, ...settings.fields.optional] } },
    key: hashKey,
    normalisationVersion: active.normalisationVersion,
  }).attributes;

  const changedRequired: string[] = [];
  const toCheck = new Set(active.fieldsToCheckAgain);
  for (const [field, signed] of Object.entries(active.attributes)) {
    if (current[field]?.hash === signed.hash) continue;
    if (signed.required) changedRequired.push(field);
    else toCheck.add(field);
  }
  for (const field of Object.keys(current)) {
    if (!(field in active.attributes)) toCheck.add(field);
  }

  if (changedRequired.length > 0) {
    await tx
      .update(item_verification)
      .set({ recordStatus: 'invalid', statusReason: 'edited', changedFields: changedRequired.sort(), updatedAt: new Date() })
      .where(eq(item_verification.recordId, active.recordId));
    await tx
      .update(items)
      .set({ verification_status: 'pending' })
      .where(and(eq(items.item_network, key.network), eq(items.item_domain, key.domain), eq(items.item_type, key.itemType), eq(items.item_id, key.itemId)));
    return 'invalidated';
  }
  const next = [...toCheck].sort();
  if (next.length === active.fieldsToCheckAgain.length) return 'none';
  await tx
    .update(item_verification)
    .set({ fieldsToCheckAgain: next, updatedAt: sql`now()` })
    .where(eq(item_verification.recordId, active.recordId));
  return 'flagged';
}

/** Marks a profile's active record invalid for a reason other than an edit (retire). */
export async function invalidateActiveVerification(tx: DbOrTx, itemId: string, reason: 'retired'): Promise<void> {
  await tx
    .update(item_verification)
    .set({ recordStatus: 'invalid', statusReason: reason, updatedAt: new Date() })
    .where(and(eq(item_verification.itemId, itemId), eq(item_verification.recordStatus, 'active')));
}
