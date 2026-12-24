import { and, eq, inArray, sql } from 'drizzle-orm';
import { items } from '@dpg/database';
import { item_verification } from '@api/db/postgres/schema';
import { uuidv7 } from '@api/db/postgres/uuidv7';
import { verificationConfig } from '@/config';
import type { DbOrTx } from '@/services/db_types';
import { verifiedFields, type Attributes } from './field_state.js';
import { itemKeyMatch, type ItemKey, type VerificationRow } from './records.js';

export type Signing =
  | { kind: 'keep' }
  | { kind: 'clear' }
  | {
      kind: 'sign';
      recordId: string;
      raw: Record<string, unknown>;
      issuerOrgId: string;
      issuerDid: string;
      issuerName: string;
      issuedAt: Date;
      actingOrgId: string;
      source: 'individual' | 'bulk_upload';
      uploadId: string | null;
      checkedAt: Date;
    };

/** The profile's current row (`pending` or `active`), if it has one. */
export async function loadCurrentRow(tx: DbOrTx, itemId: string): Promise<VerificationRow | undefined> {
  const [row] = await tx
    .select()
    .from(item_verification)
    .where(and(eq(item_verification.itemId, itemId), inArray(item_verification.recordStatus, ['pending', 'active'])))
    .limit(1);
  return row;
}

function signingColumns(signing: Signing, id: string) {
  switch (signing.kind) {
    case 'sign':
      return {
        recordId: signing.recordId,
        signedRecord: signing.raw,
        issuerOrgId: signing.issuerOrgId,
        issuerDid: signing.issuerDid,
        issuerName: signing.issuerName,
        verifiedBy: signing.actingOrgId,
        source: signing.source,
        uploadId: signing.uploadId,
        issuedAt: signing.issuedAt,
        signatureCheckedAt: signing.checkedAt,
      };
    case 'clear':
      return {
        recordId: id,
        signedRecord: null,
        issuerOrgId: null,
        issuerDid: null,
        issuerName: null,
        verifiedBy: null,
        source: null,
        uploadId: null,
        issuedAt: null,
        signatureCheckedAt: null,
      };
    case 'keep':
      return {};
  }
}

/** Writes a profile's verification row and its copies on `items`, in the caller's transaction with the profile row locked. */
export async function writeVerification(
  tx: DbOrTx,
  input: {
    key: ItemKey;
    existing: VerificationRow | undefined;
    attributes: Attributes;
    reviewFields: string[];
    status: 'pending' | 'active';
    signing: Signing;
    actor: string;
    bumpItem: boolean;
  },
): Promise<VerificationRow> {
  const id = input.existing?.id ?? uuidv7();
  const signed = signingColumns(input.signing, id);
  const state = {
    attributes: input.attributes,
    recordStatus: input.status,
    needsReview: input.reviewFields.length > 0,
    fieldsToCheckAgain: input.status === 'active' ? input.reviewFields : [],
    updatedBy: input.actor,
    ...signed,
  };
  const [row] = input.existing
    ? await tx
        .update(item_verification)
        .set({ ...state, updatedAt: new Date(), version: sql`${item_verification.version} + 1` })
        .where(eq(item_verification.id, id))
        .returning()
    : await tx
        .insert(item_verification)
        .values({
          recordId: id,
          id,
          network: input.key.network,
          domain: input.key.domain,
          itemType: input.key.itemType,
          itemId: input.key.itemId,
          level: 'verification',
          recordType: 'BlueDotsVerification',
          credentialService: 'sunbird-rc',
          normalisationVersion: verificationConfig.normalisation_version,
          hashKeyVersion: verificationConfig.hash_key_version,
          createdBy: input.actor,
          ...state,
        })
        .returning();
  if (!row) throw new Error('verification row write returned nothing');
  await tx
    .update(items)
    .set({
      verification_status: input.status === 'active' ? 'verified' : 'pending',
      verified_fields: verifiedFields(input.attributes),
      ...(input.bumpItem ? { updated_by: input.actor, version: sql`${items.version} + 1` } : {}),
    })
    .where(itemKeyMatch(input.key));
  return row;
}

/** Whether a row already holds this review state, so a save would write nothing new. */
export function reviewUnchanged(row: VerificationRow, status: 'pending' | 'active', review: string[]): boolean {
  const stored = status === 'active' ? row.fieldsToCheckAgain : [];
  const wanted = status === 'active' ? review : [];
  return (
    row.recordStatus === status &&
    row.needsReview === review.length > 0 &&
    stored.length === wanted.length &&
    stored.every((field, i) => field === wanted[i])
  );
}

/** Removes every verification row of a profile, as retire does. */
export async function removeVerification(tx: DbOrTx, itemId: string): Promise<void> {
  await tx.delete(item_verification).where(eq(item_verification.itemId, itemId));
}
