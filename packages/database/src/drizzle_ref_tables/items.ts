import {
  primaryKey,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Owner of every record copied from another Blue Dots exchange
// (drizzle/0023_items_copies.sql seeds the row): "created by an internal
// system". It has no organization membership, API key or login.
export const SYSTEM_USER_ID = 'system';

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
    created_by: text('created_by').notNull(),

    created_at: timestamp('created_at')
      .$defaultFn(() => /* @__PURE__ */ new Date())
      .notNull(),
    updated_at: timestamp('updated_at')
      .$defaultFn(() => /* @__PURE__ */ new Date())
      .notNull(),
    lifecycle_status: text('lifecycle_status').notNull().default('draft'),
    verification_status: text('verification_status').$type<'pending' | 'verified'>().notNull().default('pending'),
    source_id: text('source_id'),
    // `expires_at` (drizzle/0023) is deliberately not modelled: only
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
