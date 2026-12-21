import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '../uuidv7';
import { contact } from './contact_account';

/**
 * A contact a profile names, such as a job posting's hiring manager (#1047).
 * Links are added or removed, never edited. The foreign key to `items` covers
 * its whole primary key, because `items` is partitioned; it lives in custom
 * migration 0036, since `items` is not a Drizzle table.
 */
export const profile_contact = pgTable(
  'profile_contact',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    itemId: uuid('item_id').notNull(),
    itemNetwork: text('item_network').notNull(),
    itemDomain: text('item_domain').notNull(),
    itemType: text('item_type').notNull(),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contact.id, { onDelete: 'restrict' }),
    role: text('role').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: text('created_by').notNull(),
  },
  (t) => [
    // Leads with the items foreign key's columns, in its order, so it also
    // serves that key and the delete-by-item lookups.
    uniqueIndex('profile_contact_item_contact_role_unique').on(
      t.itemId,
      t.itemNetwork,
      t.itemDomain,
      t.itemType,
      t.contactId,
      t.role,
    ),
    index('profile_contact_contact_idx').on(t.contactId),
    check('profile_contact_role_chk', sql`${t.role} ~ '^[a-z][a-z0-9_]*$'`),
  ],
);
