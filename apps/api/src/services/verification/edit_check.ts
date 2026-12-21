import { and, eq, sql } from 'drizzle-orm';
import { compareCodeUnits, hiddenFields } from '@dpg/schemas';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { item_verification, type VerifiedAttribute } from '@api/db/postgres/schema';
import { verificationConfig } from '@/config';
import type { DbOrTx } from '@/services/db_types';
import { computeVerificationFields } from './hashing.js';
import { itemKeyMatch, itemSchemaProperties, settingsFor, type ItemKey } from './records.js';

export type EditCheckResult = 'none' | 'invalidated' | 'flagged';

/**
 * Compares a saved profile with its active verification record, inside the save's
 * transaction. A changed or emptied required field invalidates the record and sets the
 * profile back to pending. A changed optional field, or a verification field not in the
 * record that now has a value, is added to `fields_to_check_again`. A field hidden by
 * `x-show-if`, or an optional field that is now empty, just loses its tick and is never
 * flagged.
 */
export async function applyVerificationEditCheck(
  tx: DbOrTx,
  key: ItemKey,
  state: Record<string, unknown>,
  actor: string,
): Promise<EditCheckResult> {
  const hashKey = verificationConfig.hash_key;
  if (!hashKey) return 'none';
  const [active] = await tx
    .select()
    .from(item_verification)
    .where(and(eq(item_verification.itemId, key.itemId), eq(item_verification.recordStatus, 'active')))
    .limit(1);
  if (!active) return 'none';

  const settings = await settingsFor(key);
  const configured = settings ? [...settings.fields.required, ...settings.fields.optional] : [];
  const properties = await itemSchemaProperties(key);
  const hidden = new Set(hiddenFields(properties, state));
  const current = computeVerificationFields({
    state,
    properties,
    fields: { required: [], optional: [...new Set([...Object.keys(active.attributes), ...configured])] },
    key: hashKey,
    normalisationVersion: active.normalisationVersion,
  }).attributes;

  const { changedRequired, toCheck } = compareWithRecord(active.attributes, current, hidden, active.fieldsToCheckAgain);

  if (changedRequired.length > 0) {
    await tx
      .update(item_verification)
      .set({
        recordStatus: 'invalid',
        statusReason: 'edited',
        changedFields: [...changedRequired].sort(compareCodeUnits),
        updatedAt: new Date(),
        updatedBy: actor,
        version: sql`${item_verification.version} + 1`,
      })
      .where(eq(item_verification.recordId, active.recordId));
    await tx
      .update(items)
      // Same transaction as the profile edit, which already set updated_at,
      // updated_by and version; a second bump would stale the returned row.
      .set({ verification_status: 'pending' })
      .where(itemKeyMatch(key));
    return 'invalidated';
  }
  const next = [...toCheck].sort(compareCodeUnits);
  const previous = [...active.fieldsToCheckAgain].sort(compareCodeUnits);
  if (next.length === previous.length && next.every((field, i) => field === previous[i])) return 'none';
  await tx
    .update(item_verification)
    .set({ fieldsToCheckAgain: next, updatedAt: sql`now()`, updatedBy: actor, version: sql`${item_verification.version} + 1` })
    .where(eq(item_verification.recordId, active.recordId));
  return 'flagged';
}

/** Splits the fields that differ from the signed record into changed required fields and fields to check again. */
function compareWithRecord(
  signedAttributes: Record<string, VerifiedAttribute>,
  current: Record<string, VerifiedAttribute>,
  hidden: Set<string>,
  previousToCheck: string[]
): { changedRequired: string[]; toCheck: Set<string> } {
  const changedRequired: string[] = [];
  const toCheck = new Set(previousToCheck.filter((field) => !hidden.has(field)));
  for (const [field, signed] of Object.entries(signedAttributes)) {
    if (hidden.has(field)) continue;
    const now = current[field];
    if (now?.hash === signed.hash) continue;
    if (signed.required) changedRequired.push(field);
    else if (now) toCheck.add(field);
  }
  for (const field of Object.keys(current)) {
    if (!(field in signedAttributes)) toCheck.add(field);
  }
  return { changedRequired, toCheck };
}

/** Refuses to start when verified profiles exist but `VERIFICATION_HASH_KEY` is unset, since their edits could not be checked. */
export async function assertHashKeyCoversActiveRecords(): Promise<void> {
  if (verificationConfig.hash_key) return;
  const [row] = await db
    .select({ recordId: item_verification.recordId })
    .from(item_verification)
    .where(eq(item_verification.recordStatus, 'active'))
    .limit(1);
  if (row) throw new Error('verified profiles exist, but VERIFICATION_HASH_KEY is not set');
}

/** Marks a profile's active record invalid for a reason other than an edit (retire or delete). */
export async function invalidateActiveVerification(
  tx: DbOrTx,
  itemId: string,
  reason: 'retired' | 'deleted',
  actor: string,
): Promise<void> {
  await tx
    .update(item_verification)
    .set({
      recordStatus: 'invalid',
      statusReason: reason,
      updatedAt: new Date(),
      updatedBy: actor,
      version: sql`${item_verification.version} + 1`,
    })
    .where(and(eq(item_verification.itemId, itemId), eq(item_verification.recordStatus, 'active')));
}
