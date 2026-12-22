import {
  pgTable,
  text,
  integer,
  timestamp,
  uuid,
  bigserial,
  jsonb,
  index,
} from 'drizzle-orm/pg-core';
import { users } from './contact_account.js';
import { organization } from './auth.js';

/**
 * Insert-only consent ledger: one row per consent given or withdrawn, never
 * updated or deleted (a trigger refuses both). The latest row per key wins by
 * `seq`, never by timestamp; see `services/consent/ledger.ts`.
 *
 * Levels: `user` (terms/privacy — keyed on user_id) and `item`
 * (profile_creation + action — keyed on item_id, plus action_id for actions).
 * No FK to items/item_actions — both are partitioned; app-level integrity only.
 * Content is NOT stored; it is resolved from consent.json by (type, version).
 */
export const consent_record = pgTable(
  'consent_record',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    level: text('level').notNull(), // 'user' | 'item'
    consentCategory: text('consent_category').notNull(), // terms|privacy|profile_creation|action
    actionType: text('action_type'), // only for 'action' (e.g. connect, apply)
    actionStage: text('action_stage'), // only for 'action': 'initiate' | 'accept'
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    itemId: uuid('item_id'), // set for item-level rows
    actionId: uuid('action_id'), // set for action rows
    network: text('network').notNull(),
    brand: text('brand'), // which brand variant applied (client-supplied)
    documentVersion: integer('document_version').notNull(),
    source: text('source').notNull(), // signup|login|profile|action
    acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    decision: text('decision').notNull().default('given'), // given | withdrawn
    givenBy: text('given_by').notNull().default('self'), // self | guardian
    variant: text('variant'), // adult | u18; null on rows written before #1061
    actorAccountId: uuid('actor_account_id').references(() => users.id),
    actorClientId: text('actor_client_id'),
    onBehalfOrgId: text('on_behalf_org_id').references(() => organization.id),
    channel: text('channel'),
    idempotencyKey: text('idempotency_key'),
  },
  (table) => [
    index('consent_record_user_idx').on(
      table.userId,
      table.consentCategory,
      table.actionType,
      table.actionStage,
      table.seq
    ),
    index('consent_record_item_idx').on(table.itemId, table.consentCategory),
    index('consent_record_action_idx').on(table.actionId),
    index('consent_record_latest_idx').on(
      table.userId,
      table.network,
      table.consentCategory,
      table.itemId,
      table.actionType,
      table.actionStage,
      table.givenBy,
      table.seq
    ),
    index('consent_record_actor_account_idx').on(table.actorAccountId),
    index('consent_record_on_behalf_org_idx').on(table.onBehalfOrgId),
  ]
);
