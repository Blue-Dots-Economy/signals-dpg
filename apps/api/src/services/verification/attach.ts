import { and, eq, inArray, sql } from 'drizzle-orm';
import z, { compareCodeUnits } from '@dpg/schemas';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { item_verification, type VerifiedAttribute } from '@api/db/postgres/schema';
import { saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { verificationConfig } from '@/config';
import { decryptItemPrivate } from '@/utils/item_decrypt';
import { servedNetworks } from '@/routes/v1/admin/_participant_items.js';
import { computeVerificationFields } from './hashing.js';
import { itemKeyMatch, itemSchemaProperties, settingsFor, type VerificationRow } from './records.js';
import { checkSignedRecord } from './signature.js';

export const SignedRecordSchema = z
  .object({
    id: z.string().regex(/^urn:uuid:[0-9a-f-]{36}$/i),
    type: z.literal('BlueDotsVerification'),
    issuer: z.object({ id: z.string().min(1), name: z.string().min(1) }).loose(),
    organisationId: z.string().min(1),
    profileRef: z.string().min(1),
    profileType: z.string().min(1),
    attributes: z.record(z.string(), z.object({ hash: z.string().min(1), required: z.boolean() })),
    issuedAt: z.iso.datetime(),
    proof: z.object({ type: z.literal('Ed25519Signature2020'), verificationMethod: z.string().min(1) }).loose(),
  })
  .loose();

export type AttachInput = {
  /** `created_by`/`updated_by` identity of the caller. */
  actor: string;
  actingOrgId: string;
  itemId: string;
  source: 'individual' | 'bulk_upload';
  uploadId: string | null;
  signedRecord: Record<string, unknown>;
  /** Stored with the new record, in its transaction, when the caller sent an Idempotency-Key. */
  idempotency?: IdempotencyScope | null;
};

export type AttachSuccess = {
  record_id: string;
  item_id: string;
  status: 'verified';
  verified_at: string;
  verified_by: string;
  superseded_record_id: string | null;
};

export type AttachOutcome =
  | { ok: true; created: boolean; network: string; domain: string; body: AttachSuccess }
  | { ok: false; status: 400 | 404 | 409 | 422 | 503; error: string; message: string; changed_fields?: string[] };

const fail = (status: 400 | 404 | 409 | 422 | 503, error: string, message: string, changedFields?: string[]): AttachOutcome => ({
  ok: false,
  status,
  error,
  message,
  ...(changedFields ? { changed_fields: changedFields } : {}),
});

function successBody(row: VerificationRow, superseded: string | null): AttachSuccess {
  return {
    record_id: row.recordId,
    item_id: row.itemId,
    status: 'verified',
    verified_at: row.signatureCheckedAt.toISOString(),
    verified_by: row.verifiedBy,
    superseded_record_id: superseded,
  };
}

/** Outcome for a record id already stored: the same success for a replay of the active record, else why it is refused. */
function replayOutcome(existing: VerificationRow, itemId: string, key: { network: string; domain: string }): AttachOutcome {
  if (existing.itemId !== itemId) return fail(400, 'INVALID_RECORD', 'this record id belongs to another profile');
  if (existing.recordStatus !== 'active') {
    const changed = existing.statusReason === 'edited' ? existing.changedFields : undefined;
    return fail(409, 'RECORD_NOT_ACTIVE', 'this record is no longer the profile\'s active verification', changed);
  }
  return { ok: true, created: false, network: key.network, domain: key.domain, body: successBody(existing, null) };
}

/** Fields whose signed entry differs from what the profile would sign now. */
function diffAttributes(signed: Record<string, VerifiedAttribute>, current: Record<string, VerifiedAttribute>): string[] {
  const names = new Set([...Object.keys(signed), ...Object.keys(current)]);
  return [...names]
    .filter((n) => signed[n]?.hash !== current[n]?.hash || signed[n]?.required !== current[n]?.required)
    .sort(compareCodeUnits);
}

/**
 * Checks a record Sunbird RC signed and stores it as the profile's active record,
 * in the order of the design's attach checks. Never throws for a caller error.
 */
export async function attachVerification(input: AttachInput): Promise<AttachOutcome> {
  const [item] = await db
    .select({
      network: items.item_network,
      domain: items.item_domain,
      itemType: items.item_type,
      itemState: items.item_state,
      itemPrivateState: items.item_private_state,
      lifecycle: items.lifecycle_status,
      custodian: items.custodian_org_id,
      sourceId: items.source_id,
    })
    .from(items)
    .where(and(inArray(items.item_network, servedNetworks()), eq(items.item_id, input.itemId)))
    .limit(1);
  if (!item) return fail(404, 'ITEM_NOT_FOUND_OR_FORBIDDEN', 'profile not found');
  const key = { network: item.network, domain: item.domain, itemType: item.itemType, itemId: input.itemId };

  const settings = await settingsFor(key);
  if (!settings || !verificationConfig.hash_key || !verificationConfig.did_host) {
    return fail(409, 'VERIFICATION_NOT_ENABLED', 'verification is not on for this profile type');
  }
  if (item.custodian !== input.actingOrgId) return fail(404, 'ITEM_NOT_FOUND_OR_FORBIDDEN', 'profile not found');

  const draftFromUpload =
    item.lifecycle === 'draft' && input.source === 'bulk_upload' && input.uploadId !== null && input.uploadId === item.sourceId;
  if (item.lifecycle !== 'live' && !draftFromUpload) return fail(409, 'NOT_VERIFIABLE', 'this profile cannot be verified now');

  const parsed = SignedRecordSchema.safeParse(input.signedRecord);
  if (!parsed.success || parsed.data.profileRef !== input.itemId || parsed.data.profileType !== item.domain) {
    return fail(400, 'INVALID_RECORD', 'the signed record is not a verification record for this profile');
  }
  const record = parsed.data;

  const [existing] = await db.select().from(item_verification).where(eq(item_verification.recordId, record.id)).limit(1);
  if (existing) return replayOutcome(existing, input.itemId, key);

  const signature = await checkSignedRecord({
    record: input.signedRecord,
    issuerDid: record.issuer.id,
    organisationId: record.organisationId,
    verificationMethod: record.proof.verificationMethod,
    didHost: verificationConfig.did_host,
    fetchBaseUrl: verificationConfig.did_fetch_base_url ?? `https://${verificationConfig.did_host}`,
  });
  if (!signature.ok) return fail(signature.error === 'ISSUER_UNREACHABLE' ? 503 : 422, signature.error, signature.message);

  const properties = await itemSchemaProperties(key);
  const hashKey = verificationConfig.hash_key;

  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ itemState: items.item_state, itemPrivateState: items.item_private_state, lifecycle: items.lifecycle_status })
      .from(items)
      .where(itemKeyMatch(key))
      .for('update');
    if (!locked || (locked.lifecycle !== 'live' && !(draftFromUpload && locked.lifecycle === 'draft'))) {
      return fail(409, 'NOT_VERIFIABLE', 'this profile cannot be verified now');
    }
    const { mergedState } = decryptItemPrivate({ item_state: locked.itemState, item_private_state: locked.itemPrivateState });
    const now = computeVerificationFields({
      state: mergedState,
      properties,
      fields: settings.fields,
      key: hashKey,
      normalisationVersion: verificationConfig.normalisation_version,
    });
    const changed = now.missingRequired.length > 0 ? [...now.missingRequired].sort(compareCodeUnits) : diffAttributes(record.attributes, now.attributes);
    if (changed.length > 0) return fail(409, 'DETAILS_CHANGED', 'the profile changed after it was signed', changed);

    const [active] = await tx
      .select()
      .from(item_verification)
      .where(and(eq(item_verification.itemId, key.itemId), eq(item_verification.recordStatus, 'active')))
      .limit(1);
    if (active?.fieldsToCheckAgain.length === 0) {
      return fail(409, 'NOTHING_TO_CHECK', 'the profile is already verified with nothing new to check');
    }
    if (active) {
      await tx
        .update(item_verification)
        .set({ recordStatus: 'superseded', updatedAt: new Date(), updatedBy: input.actor, version: sql`${item_verification.version} + 1` })
        .where(eq(item_verification.recordId, active.recordId));
    }
    const checkedAt = new Date();
    const [row] = await tx
      .insert(item_verification)
      .values({
        recordId: record.id,
        network: key.network,
        domain: key.domain,
        itemType: key.itemType,
        itemId: key.itemId,
        level: 'verification',
        recordType: record.type,
        credentialService: 'sunbird-rc',
        issuerOrgId: record.organisationId,
        issuerDid: record.issuer.id,
        issuerName: record.issuer.name,
        verifiedBy: input.actingOrgId,
        source: input.source,
        uploadId: input.uploadId,
        recordStatus: 'active',
        attributes: record.attributes,
        normalisationVersion: verificationConfig.normalisation_version,
        hashKeyVersion: verificationConfig.hash_key_version,
        signedRecord: input.signedRecord,
        issuedAt: new Date(record.issuedAt),
        signatureCheckedAt: checkedAt,
        createdBy: input.actor,
        updatedBy: input.actor,
      })
      .returning();
    await tx
      .update(items)
      // No updated_at: verifying is not a profile edit (participant-verification design).
      .set({ verification_status: 'verified', updated_by: input.actor, version: sql`${items.version} + 1` })
      .where(itemKeyMatch(key));
    const body = successBody(row, active?.recordId ?? null);
    if (input.idempotency) await saveResponse(tx, input.idempotency, 201, body);
    return { ok: true, created: true, network: key.network, domain: key.domain, body };
  });
}
