import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '../uuidv7';

/** One signed field entry: the keyed hash and whether the field was required when signed. */
export type VerifiedAttribute = { hash: string; required: boolean };

/** One field's stored state: its signed entry plus whether the value still stands and who ticked it when. */
export type FieldEntry = VerifiedAttribute & { valid: boolean; verified_by: string; verified_at: string };

/** A profile's verification: one `pending` or `active` row per profile; its foreign key to `items` is in custom migration 0053. */
export const item_verification = pgTable(
  'item_verification',
  {
    recordId: text('record_id').primaryKey(),
    id: uuid('id').notNull().default(sql`signals_uuidv7()`).unique('item_verification_id_unique').$defaultFn(uuidv7),
    network: text('network').notNull(),
    domain: text('domain').notNull(),
    itemType: text('item_type').notNull(),
    itemId: uuid('item_id').notNull(),
    level: text('level').notNull(),
    recordType: text('record_type').notNull(),
    credentialService: text('credential_service').notNull(),
    issuerOrgId: text('issuer_org_id'),
    issuerDid: text('issuer_did'),
    issuerName: text('issuer_name'),
    verifiedBy: text('verified_by'),
    source: text('source'),
    uploadId: text('upload_id'),
    recordStatus: text('record_status').notNull(),
    statusReason: text('status_reason'),
    changedFields: text('changed_fields').array().notNull().default(sql`'{}'::text[]`),
    fieldsToCheckAgain: text('fields_to_check_again').array().notNull().default(sql`'{}'::text[]`),
    attributes: jsonb('attributes').$type<Record<string, FieldEntry>>().notNull(),
    needsReview: boolean('needs_review').notNull().default(false),
    normalisationVersion: integer('normalisation_version').notNull(),
    hashKeyVersion: integer('hash_key_version').notNull(),
    signedRecord: jsonb('signed_record').$type<Record<string, unknown>>(),
    issuedAt: timestamp('issued_at', { withTimezone: true }),
    signatureCheckedAt: timestamp('signature_checked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: text('created_by'),
    updatedBy: text('updated_by'),
    version: integer('version').notNull().default(1),
  },
  (table) => [
    uniqueIndex('item_verification_current_idx')
      .on(table.itemId)
      .where(sql`${table.recordStatus} IN ('pending', 'active')`),
    index('item_verification_item_idx').on(table.itemId, table.network, table.domain, table.itemType),
    index('item_verification_needs_review_idx')
      .on(table.itemId)
      .where(sql`${table.needsReview}`),
    index('item_verification_last_invalid_idx')
      .on(table.itemId, table.updatedAt.desc())
      .where(sql`${table.recordStatus} = 'invalid'`),
    check('item_verification_status_allowed', sql`${table.recordStatus} IN ('pending', 'active', 'superseded', 'invalid')`),
    check('item_verification_source_allowed', sql`${table.source} IN ('individual', 'bulk_upload')`),
    check('item_verification_level_allowed', sql`${table.level} IN ('verification')`),
  ]
);
