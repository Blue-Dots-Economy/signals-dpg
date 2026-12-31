import { eq } from 'drizzle-orm';
import { hiddenFields } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { item_verification } from '@api/db/postgres/schema';
import { verificationConfig } from '@/config';
import type { DbOrTx } from '@/services/db_types';
import { is_populated } from '@/services/metrics/profile_completion.js';
import { hashField, normaliseValue } from './hashing.js';
import { fieldStates, planEdit, reviewFields } from './field_state.js';
import { itemSchemaProperties, settingsFor, type ItemKey } from './records.js';
import { loadCurrentRow, reviewUnchanged, writeVerification } from './store.js';

export type EditCheckResult = 'none' | 'invalidated' | 'flagged';

/**
 * Updates a profile's verification after a participant's save, inside its
 * transaction. Only fields in `delta` are hashed; Signals never signs here.
 */
export async function applyVerificationEditCheck(
  tx: DbOrTx,
  key: ItemKey,
  state: Record<string, unknown>,
  delta: Record<string, unknown>,
  actor: string,
): Promise<EditCheckResult> {
  const hashKey = verificationConfig.hash_key;
  if (!hashKey) return 'none';
  const existing = await loadCurrentRow(tx, key.itemId);
  if (!existing) return 'none';

  const [settings, properties] = await Promise.all([settingsFor(key), itemSchemaProperties(key)]);
  const fields = settings?.fields ?? { required: [], optional: [] };
  const hidden = new Set(hiddenFields(properties, state));
  const filled = new Set([...fields.required, ...fields.optional, ...Object.keys(existing.attributes)].filter((f) => is_populated(state[f])));
  const plan = planEdit({
    attributes: existing.attributes,
    touched: new Set(Object.keys(delta)),
    hidden,
    filled,
    hashOf: (field) => hashField(field, normaliseValue(state[field], properties[field], existing.normalisationVersion), hashKey),
  });
  const review = reviewFields(fieldStates({ fields, hidden, filled, attributes: plan.attributes }));
  const status = existing.recordStatus === 'active' && !plan.requiredLost ? 'active' : 'pending';
  if (!plan.dirty && reviewUnchanged(existing, status, review)) return 'none';
  const goesPending = existing.recordStatus === 'active' && status === 'pending';

  await writeVerification(tx, {
    key,
    existing,
    attributes: plan.attributes,
    reviewFields: review,
    status,
    signing: goesPending ? { kind: 'clear' } : { kind: 'keep' },
    actor,
    bumpItem: false,
  });
  return goesPending ? 'invalidated' : 'flagged';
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
