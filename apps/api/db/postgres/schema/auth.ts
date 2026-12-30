import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  index,
  check,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './contact_account.js';

export const organization = pgTable('organization', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').unique(),
  logo: text('logo'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  metadata: text('metadata'),
  type: text('type'),
  // Unused since #1264: the default aggregator is `DEFAULT_AGGREGATORS` config.
  // Kept until pods that still read it are gone, then dropped with its triggers
  // and `aggregator_default_audit`.
  defaultForBindings: text('default_for_bindings').array(),
  // Reference-copy bookkeeping of the aggregator rows written before #1264.
  sourceVersion: integer('source_version'),
  syncedAt: timestamp('synced_at', { withTimezone: true }),
}, (table) => [
  // The flag grants PII-decrypt rights over the users it captures, so it must
  // never land on a `network_service` org. Approval state lives in
  // aggregator-dpg, so this constraint is the only half enforceable here.
  check(
    'organization_default_requires_aggregator',
    sql`${table.defaultForBindings} IS NULL OR ${table.type} = 'aggregator'`,
  ),
  // `type` is plain text, so this constraint moves an invalid value's failure
  // to the INSERT instead of a later `403 ACTING_ORG_TYPE_NOT_ALLOWED`. NULL
  // stays permitted for pre-existing rows (the acting-org preHandler refuses
  // it). Adding a value is a migration on purpose: an org type is an
  // authorization tier, and `_resolve_acting_actor.ts` must learn its reach in
  // the same change.
  check(
    'organization_type_allowed',
    sql`${table.type} IS NULL OR ${table.type} IN ('aggregator', 'network_service')`,
  ),
]);

export const member = pgTable('member', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organization.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  role: text('role').default('member').notNull(),
  teamId: text('team_id'),
  createdAt: timestamp('created_at').notNull(),
}, (table) => [index('member_user_idx').on(table.userId)]);

export const apikey = pgTable('apikey', {
  id: text('id').primaryKey(),
  configId: text('config_id').notNull().default('default'),
  name: text('name'),
  // First raw-key chars, for display only. The raw key is never stored.
  start: text('start'),
  referenceId: text('reference_id').notNull(),
  prefix: text('prefix'),
  // SHA-256(raw_key) base64url-encoded without padding (43 chars), as
  // `hashApiKey` in plugins/auth/verify_api_key.ts computes it. Never store the
  // raw key; see apps/api/scripts/seed_service_users.ts for minting.
  key: text('key').notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  refillInterval: integer('refill_interval'),
  refillAmount: integer('refill_amount'),
  lastRefillAt: timestamp('last_refill_at'),
  enabled: boolean('enabled').default(true),
  rateLimitEnabled: boolean('rate_limit_enabled').default(true),
  rateLimitTimeWindow: integer('rate_limit_time_window').default(86400000),
  rateLimitMax: integer('rate_limit_max').default(10),
  requestCount: integer('request_count'),
  remaining: integer('remaining'),
  lastRequest: timestamp('last_request'),
  expiresAt: timestamp('expires_at'),
  createdAt: timestamp('created_at').notNull(),
  updatedAt: timestamp('updated_at').notNull(),
  permissions: text('permissions'),
  metadata: text('metadata'),
}, (table) => [index('apikey_user_idx').on(table.userId)]);
