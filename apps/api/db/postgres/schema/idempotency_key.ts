import { integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Stored responses for `Idempotency-Key` retries on create routes
 * (docs/standards/api-standard.md, safe retries). Operational: rows live 24 h,
 * are ignored once expired, and are deleted by the caller's next keyed write.
 */
export const idempotency_key = pgTable(
  'idempotency_key',
  {
    callerId: text('caller_id').notNull(),
    route: text('route').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').$type<unknown>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ name: 'idempotency_key_pkey', columns: [table.callerId, table.route, table.key] })]
);
