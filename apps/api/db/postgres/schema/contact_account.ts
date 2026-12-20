import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { uuidv7 } from '../uuidv7';
import { organization } from './auth.js';

const tz = { withTimezone: true } as const;

const standardColumns = {
  createdAt: timestamp('created_at', tz).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedAt: timestamp('updated_at', tz).notNull().defaultNow(),
  updatedBy: text('updated_by').notNull(),
  version: integer('version').notNull().default(1),
};

export const accountType = pgEnum('account_type', ['participant', 'service']);

/** One row per person's phone or email: what finds and reaches them. Phone and email are encrypted. */
export const contact = pgTable(
  'contact',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    phoneEnc: text('phone_enc'),
    phoneHash: text('phone_hash'),
    emailEnc: text('email_enc'),
    emailHash: text('email_hash'),
    phoneVerifiedAt: timestamp('phone_verified_at', tz),
    emailVerifiedAt: timestamp('email_verified_at', tz),
    ...standardColumns,
  },
  (t) => [
    uniqueIndex('contact_phone_hash_unique').on(t.phoneHash).where(sql`${t.phoneHash} IS NOT NULL`),
    uniqueIndex('contact_email_hash_unique').on(t.emailHash).where(sql`${t.emailHash} IS NOT NULL`),
    check('contact_phone_or_email_chk', sql`${t.phoneHash} IS NOT NULL OR ${t.emailHash} IS NOT NULL`),
    check('contact_phone_pair_chk', sql`(${t.phoneEnc} IS NULL) = (${t.phoneHash} IS NULL)`),
    check('contact_email_pair_chk', sql`(${t.emailEnc} IS NULL) = (${t.emailHash} IS NULL)`),
  ],
);

/** One account per contact per account type. Service accounts have no contact. */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    accountType: accountType('account_type').notNull(),
    nameEnc: text('name_enc'),
    contactId: uuid('contact_id').references(() => contact.id, { onDelete: 'restrict' }),
    age: integer('age'),
    domains: text('domains').array(),
    role: text('role'),
    banned: boolean('banned').notNull().default(false),
    banReason: text('ban_reason'),
    banExpires: timestamp('ban_expires', tz),
    tags: jsonb('tags').notNull().default({}),
    onboardedByOrgId: text('onboarded_by_org_id').references(() => organization.id),
    onboardedByDefault: boolean('onboarded_by_default').notNull().default(false),
    onboardedVia: text('onboarded_via'),
    onboardedSourceId: text('onboarded_source_id'),
    onboardedAt: timestamp('onboarded_at', tz),
    ...standardColumns,
  },
  (t) => [
    check('users_contact_required_chk', sql`${t.accountType} = 'service' OR ${t.contactId} IS NOT NULL`),
    uniqueIndex('users_contact_type_unique').on(t.contactId, t.accountType),
    index('users_onboarded_by_org_idx').on(t.onboardedByOrgId),
  ],
);

/** One row per sign-in method, mapping a provider subject to one account. */
export const user_identities = pgTable(
  'user_identities',
  {
    provider: text('provider').notNull(),
    subject: text('subject').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', tz).notNull().defaultNow(),
    createdBy: text('created_by').notNull(),
  },
  (t) => [
    primaryKey({ name: 'user_identities_pkey', columns: [t.provider, t.subject] }),
    index('user_identities_user_idx').on(t.userId),
  ],
);
