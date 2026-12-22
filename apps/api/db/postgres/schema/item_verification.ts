import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/** One signed field entry: the keyed hash and whether the field was required when signed. */
export type VerifiedAttribute = { hash: string; required: boolean };

/**
 * Signed verification records, one row per record, at most one `active` per profile.
 *
 * No FK to `items` (partitioned); the profile row is locked when a record is saved.
 * Rows are never deleted; only status, reason and the field lists change.
 */
export const item_verification = pgTable(
  'item_verification',
  {
    recordId: text('record_id').primaryKey(),
    network: text('network').notNull(),
    domain: text('domain').notNull(),
    itemType: text('item_type').notNull(),
    itemId: uuid('item_id').notNull(),
    level: text('level').notNull(),
    recordType: text('record_type').notNull(),
    credentialService: text('credential_service').notNull(),
    issuerOrgId: text('issuer_org_id').notNull(),
    issuerDid: text('issuer_did').notNull(),
    issuerName: text('issuer_name').notNull(),
    verifiedBy: text('verified_by').notNull(),
    source: text('source').notNull(),
    uploadId: text('upload_id'),
    recordStatus: text('record_status').notNull(),
    statusReason: text('status_reason'),
    changedFields: text('changed_fields').array().notNull().default(sql`'{}'::text[]`),
    fieldsToCheckAgain: text('fields_to_check_again').array().notNull().default(sql`'{}'::text[]`),
    attributes: jsonb('attributes').$type<Record<string, VerifiedAttribute>>().notNull(),
    normalisationVersion: integer('normalisation_version').notNull(),
    hashKeyVersion: integer('hash_key_version').notNull(),
    signedRecord: jsonb('signed_record').$type<Record<string, unknown>>().notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    signatureCheckedAt: timestamp('signature_checked_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: text('created_by'),
    updatedBy: text('updated_by'),
    version: integer('version').notNull().default(1),
  },
  (table) => [
    uniqueIndex('item_verification_active_idx')
      .on(table.itemId)
      .where(sql`${table.recordStatus} = 'active'`),
    index('item_verification_last_invalid_idx')
      .on(table.itemId, table.updatedAt.desc())
      .where(sql`${table.recordStatus} = 'invalid'`),
    check('item_verification_status_allowed', sql`${table.recordStatus} IN ('active', 'superseded', 'invalid')`),
    check('item_verification_source_allowed', sql`${table.source} IN ('individual', 'bulk_upload')`),
    check('item_verification_level_allowed', sql`${table.level} IN ('verification')`),
  ]
);
