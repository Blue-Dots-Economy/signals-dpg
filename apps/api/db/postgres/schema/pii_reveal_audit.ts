import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, uuid, index } from 'drizzle-orm/pg-core';
import { users } from './contact_account.js';

/**
 * Append-only audit of PII reveals: action contact details and exports (one
 * row per revealed counterparty, with the action) and `GET /api/v1/items`
 * reveals (one row per revealed item, no action, so the action columns are
 * null). No updates, no deletes wired up.
 *
 * No FK to item_actions or items — both are partitioned and a single-column FK
 * isn't possible. App-level integrity: the handler always reads the action and
 * item rows before inserting.
 */
export const pii_reveal_audit = pgTable(
  'pii_reveal_audit',
  {
    revealId: uuid('reveal_id').primaryKey().defaultRandom(),
    actionId: uuid('action_id'),
    viewerUserId: uuid('viewer_user_id')
      .notNull()
      .references(() => users.id),
    revealedItemId: uuid('revealed_item_id').notNull(),
    revealedItemOwner: uuid('revealed_item_owner')
      .notNull()
      .references(() => users.id),
    revealedActionType: text('revealed_action_type'),
    revealedActionStatusAtView: text('revealed_action_status_at_view'),
    viewedAt: timestamp('viewed_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // An action reveal names its action, type and status; an item reveal none of them.
    check(
      'pii_reveal_audit_action_columns_together',
      sql`(${table.actionId} IS NULL AND ${table.revealedActionType} IS NULL AND ${table.revealedActionStatusAtView} IS NULL)
        OR (${table.actionId} IS NOT NULL AND ${table.revealedActionType} IS NOT NULL AND ${table.revealedActionStatusAtView} IS NOT NULL)`,
    ),
    index('pii_reveal_audit_viewer_idx').on(table.viewerUserId, table.viewedAt),
    index('pii_reveal_audit_item_idx').on(table.revealedItemId, table.viewedAt),
    index('pii_reveal_audit_item_owner_idx').on(table.revealedItemOwner),
  ]
);
