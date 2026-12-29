import { and, eq, inArray } from 'drizzle-orm';
import z, { hiddenFields } from '@dpg/schemas';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { item_verification } from '@api/db/postgres/schema';
import { saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { verificationConfig } from '@/config';
import { decryptItemPrivate } from '@/utils/item_decrypt';
import { servedNetworks } from '@/routes/v1/admin/_participant_items.js';
import { currentFieldHashes } from './hashing.js';
import { diffSigned, planSave, verifiedFields, type SavePlan } from './field_state.js';
import { itemKeyMatch, itemSchemaProperties, settingsFor, type VerificationRow } from './records.js';
import { loadCurrentRow, reviewUnchanged, writeVerification, type Signing } from './store.js';
import { checkSignedRecord } from './signature.js';
import type { CustodyCheck } from '@/services/authz/caller';
import type { ProfileCustody } from '@/services/authz/profile_reach';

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
  /** Who ticked: a coordinator id, or the org id for an org-wide call. */
  verifiedBy: string;
  /** Whether the call reaches a profile with this custodian. */
  reaches: (profile: ProfileCustody) => Promise<CustodyCheck>;
  itemId: string;
  source: 'individual' | 'bulk_upload';
  uploadId: string | null;
  /** Fields newly ticked, each with the hash the caller read. */
  verify?: Record<string, string>;
  /** Ticked fields to untick. */
  revoke?: string[];
  signedRecord?: Record<string, unknown> | null;
  /** Stored with the outcome, in its transaction, when the caller sent an Idempotency-Key. */
  idempotency?: IdempotencyScope | null;
};

export type AttachSuccess = {
  record_id: string;
  item_id: string;
  status: 'pending' | 'verified';
  verified_at: string;
  verified_by: string;
  superseded_record_id: null;
  signed: boolean;
  verified_fields: string[];
  version: number;
};

type FailStatus = 400 | 404 | 409 | 422 | 503;

export type AttachOutcome =
  | { ok: true; created: boolean; changed: boolean; network: string; domain: string; body: AttachSuccess }
  | { ok: false; status: FailStatus; error: string; message: string; changed_fields?: string[] };

const fail = (status: FailStatus, error: string, message: string, changedFields?: string[]): AttachOutcome => ({
  ok: false,
  status,
  error,
  message,
  ...(changedFields ? { changed_fields: changedFields } : {}),
});

function successBody(row: VerificationRow, signed: boolean, verifiedBy: string): AttachSuccess {
  return {
    record_id: row.recordId,
    item_id: row.itemId,
    status: row.recordStatus === 'active' ? 'verified' : 'pending',
    verified_at: row.updatedAt.toISOString(),
    verified_by: row.verifiedBy ?? verifiedBy,
    superseded_record_id: null,
    signed,
    verified_fields: verifiedFields(row.attributes),
    version: row.version,
  };
}

type SignedRecord = z.infer<typeof SignedRecordSchema>;
type PlannedSave = Extract<SavePlan, { ok: true }>;

/** Parses the signed record and answers a replay of the one already on the row, before any signature check. */
async function readRecord(
  input: AttachInput,
  domain: string,
): Promise<{ record: SignedRecord | null; replay?: AttachOutcome }> {
  if (!input.signedRecord) return { record: null };
  const parsed = SignedRecordSchema.safeParse(input.signedRecord);
  if (!parsed.success || parsed.data.profileRef !== input.itemId || parsed.data.profileType !== domain) {
    return { record: null, replay: fail(400, 'INVALID_RECORD', 'the signed record is not a verification record for this profile') };
  }
  const [existing] = await db.select().from(item_verification).where(eq(item_verification.recordId, parsed.data.id)).limit(1);
  if (!existing) return { record: parsed.data };
  if (existing.itemId !== input.itemId) return { record: null, replay: fail(400, 'INVALID_RECORD', 'this record id belongs to another profile') };
  if (existing.recordStatus !== 'active') {
    return { record: null, replay: fail(409, 'DETAILS_CHANGED', 'a later save has moved past this signed record') };
  }
  return { record: null, replay: { ok: true, created: false, changed: false, network: existing.network, domain: existing.domain, body: successBody(existing, true, input.verifiedBy) } };
}

function verifiableNow(lifecycle: string, draftAllowed: boolean): boolean {
  return lifecycle === 'live' || (draftAllowed && lifecycle === 'draft');
}

/** A save that only takes ticks off, so it is allowed on any draft. */
function removesOnly(input: AttachInput): boolean {
  return Object.keys(input.verify ?? {}).length === 0 && (input.revoke?.length ?? 0) > 0;
}

function checkRecordFits(record: SignedRecord | null, plan: PlannedSave, signedAlready: boolean): AttachOutcome | null {
  const needsRecord = plan.verified && (plan.changed || !signedAlready);
  if (needsRecord && !record) return fail(409, 'DETAILS_CHANGED', 'a signed record of the verified fields is needed');
  if (!needsRecord && record) return fail(409, 'DETAILS_CHANGED', 'nothing new to sign');
  if (!record) return null;
  const changed = diffSigned(record.attributes, plan.signedAttributes);
  return changed.length > 0 ? fail(409, 'DETAILS_CHANGED', 'the signed record does not match the verified fields', changed) : null;
}

function signingFor(record: SignedRecord | null, status: 'pending' | 'active', input: AttachInput, now: Date): Signing {
  if (record) {
    return {
      kind: 'sign',
      recordId: record.id,
      raw: input.signedRecord ?? {},
      issuerOrgId: record.organisationId,
      issuerDid: record.issuer.id,
      issuerName: record.issuer.name,
      issuedAt: new Date(record.issuedAt),
      verifiedBy: input.verifiedBy,
      source: input.source,
      uploadId: input.uploadId,
      checkedAt: now,
    };
  }
  return status === 'pending' ? { kind: 'clear' } : { kind: 'keep' };
}

/**
 * Saves a coordinator's ticks and revokes and, when the profile is Verified after
 * the save and its ticks changed, the record Sunbird RC signed. Never throws for a
 * caller error.
 */
export async function attachVerification(input: AttachInput): Promise<AttachOutcome> {
  const [item] = await db
    .select({
      network: items.item_network,
      domain: items.item_domain,
      itemType: items.item_type,
      lifecycle: items.lifecycle_status,
      custodian_org_id: items.custodian_org_id,
      custodian_coordinator_id: items.custodian_coordinator_id,
      sourceId: items.source_id,
    })
    .from(items)
    .where(and(inArray(items.item_network, servedNetworks()), eq(items.item_id, input.itemId)))
    .limit(1);
  if (!item) return fail(404, 'ITEM_NOT_FOUND_OR_FORBIDDEN', 'profile not found');
  const key = { network: item.network, domain: item.domain, itemType: item.itemType, itemId: input.itemId };

  const settings = await settingsFor(key);
  const hashKey = verificationConfig.hash_key;
  if (!settings || !hashKey || !verificationConfig.did_host) {
    return fail(409, 'VERIFICATION_NOT_ENABLED', 'verification is not on for this profile type');
  }
  const custody = await input.reaches(item);
  if (custody === 'unavailable') return fail(503, 'PERMISSIONS_UNAVAILABLE', 'permissions could not be checked; try again shortly');
  if (custody === 'not_found') return fail(404, 'ITEM_NOT_FOUND_OR_FORBIDDEN', 'profile not found');

  const draftAllowed =
    removesOnly(input) || (input.source === 'bulk_upload' && input.uploadId !== null && input.uploadId === item.sourceId);
  if (!verifiableNow(item.lifecycle, draftAllowed)) return fail(409, 'NOT_VERIFIABLE', 'this profile cannot be verified now');

  const { record, replay } = await readRecord(input, item.domain);
  if (replay) return replay;
  if (record) {
    const signature = await checkSignedRecord({
      record: input.signedRecord ?? {},
      issuerDid: record.issuer.id,
      organisationId: record.organisationId,
      verificationMethod: record.proof.verificationMethod,
      didHost: verificationConfig.did_host,
      fetchBaseUrl: verificationConfig.did_fetch_base_url ?? `https://${verificationConfig.did_host}`,
    });
    if (!signature.ok) return fail(signature.error === 'ISSUER_UNREACHABLE' ? 503 : 422, signature.error, signature.message);
  }

  const properties = await itemSchemaProperties(key);

  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ itemState: items.item_state, itemPrivateState: items.item_private_state, lifecycle: items.lifecycle_status, orgId: items.custodian_org_id, coordinatorId: items.custodian_coordinator_id })
      .from(items)
      .where(itemKeyMatch(key))
      .for('update');
    // Reach was checked before the lock: a move since then is refused.
    if (locked?.orgId !== item.custodian_org_id || locked.coordinatorId !== item.custodian_coordinator_id) return fail(404, 'ITEM_NOT_FOUND_OR_FORBIDDEN', 'profile not found');
    if (!verifiableNow(locked.lifecycle, draftAllowed)) {
      return fail(409, 'NOT_VERIFIABLE', 'this profile cannot be verified now');
    }
    const { mergedState } = decryptItemPrivate({ item_state: locked.itemState, item_private_state: locked.itemPrivateState });
    const existing = await loadCurrentRow(tx, key.itemId);
    const now = new Date();
    const plan = planSave({
      fields: settings.fields,
      hidden: new Set(hiddenFields(properties, mergedState)),
      current: currentFieldHashes({
        state: mergedState,
        properties,
        fields: settings.fields,
        key: hashKey,
        normalisationVersion: existing?.normalisationVersion ?? verificationConfig.normalisation_version,
      }),
      attributes: existing?.attributes ?? {},
      verify: input.verify,
      revoke: input.revoke,
      verifiedBy: input.verifiedBy,
      now: now.toISOString(),
    });
    if (!plan.ok) return plan;

    const recordProblem = checkRecordFits(record, plan, existing?.recordStatus === 'active');
    if (recordProblem) return recordProblem;

    const status = plan.verified && (record !== null || existing?.recordStatus === 'active') ? 'active' : 'pending';
    if (existing && !plan.dirty && reviewUnchanged(existing, status, plan.reviewFields)) {
      const body = successBody(existing, false, input.verifiedBy);
      if (input.idempotency) await saveResponse(tx, input.idempotency, 200, body);
      return { ok: true, created: false, changed: false, network: key.network, domain: key.domain, body };
    }

    const signing = signingFor(record, status, input, now);
    const row = await writeVerification(tx, {
      key,
      existing,
      attributes: plan.attributes,
      reviewFields: plan.reviewFields,
      status,
      signing,
      actor: input.actor,
      bumpItem: true,
    });
    const body = successBody(row, record !== null, input.verifiedBy);
    const created = !existing;
    if (input.idempotency) await saveResponse(tx, input.idempotency, created ? 201 : 200, body);
    return { ok: true, created, changed: true, network: key.network, domain: key.domain, body };
  });
}
