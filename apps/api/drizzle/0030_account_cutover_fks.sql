-- Custom migration: items and item_actions stop referencing the old "user" table.
-- Drizzle cannot manage these partitioned tables, so the change is hand-written.
-- The columns stay text and carry no foreign key afterwards; the account cut-over
-- restores them as uuid foreign keys to "users". Constraints on the partitioned
-- parents are inherited by every partition, so dropping them here covers all.
ALTER TABLE "items" DROP CONSTRAINT IF EXISTS "items_created_by_fk";--> statement-breakpoint
ALTER TABLE "item_actions" DROP CONSTRAINT IF EXISTS "item_actions_performed_by_service_user_id_user_id_fk";
