import {
  integer,
  smallint,
  primaryKey,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Owner of every record copied from another Blue Dots exchange: a service
// account seeded by drizzle/0059_items_copies.sql with no organization
// membership, API key or login. signals-search writes the same id.
export const SYSTEM_USER_ID = '00000000-0000-4000-8000-000000000001';

// Drizzle reference table for the partitioned `items` parent table.
export const items = pgTable(
  'items',
  {
    item_network: text('item_network').notNull(),
    item_domain: text('item_domain').notNull(),
    item_type: text('item_type').notNull(),
    item_id: uuid('item_id').defaultRandom().notNull(),

    item_instance_url: text('item_instance_url').notNull(),
    item_schema_url: text('item_schema_url').notNull(),

    item_state: jsonb('item_state')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    item_private_state: text('item_private_state').notNull().default(''),
    item_locations: jsonb('item_locations')
      .$type<Array<{ lat: number; lng: number; label?: string }>>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    created_by: uuid('created_by').notNull(),

    created_at: timestamp('created_at')
      .$defaultFn(() => /* @__PURE__ */ new Date())
      .notNull(),
    updated_at: timestamp('updated_at')
      .$defaultFn(() => /* @__PURE__ */ new Date())
      .notNull(),
    lifecycle_status: text('lifecycle_status').notNull().default('draft'),
    verification_status: text('verification_status').$type<'pending' | 'verified'>().notNull().default('pending'),
    verified_fields: text('verified_fields').array().notNull().default(sql`'{}'::text[]`),
    source_id: text('source_id'),
    // aggregator-dpg's organisation and coordinator (its `users.id`) looking after the profile (#1264).
    custodian_org_id: text('custodian_org_id'),
    custodian_coordinator_id: uuid('custodian_coordinator_id'),
    // `account:<uuid>` or `service:<client_id>`; created_by above is the owner account (#1045).
    updated_by: text('updated_by'),
    version: integer('version').notNull().default(1),
    // Set only when the subject is not the owner (a minor's profile, #1095).
    subject_birth_year: smallint('subject_birth_year'),
    // `expires_at` (drizzle/0059) is deliberately not modelled: only
    // signals-search reads or writes it, and @dpg/schemas derives the item
    // request and response schemas from this table.
  },
  (table) => [
    primaryKey({
      columns: [
        table.item_network,
        table.item_domain,
        table.item_type,
        table.item_id,
      ],
    }),
  ]
);
