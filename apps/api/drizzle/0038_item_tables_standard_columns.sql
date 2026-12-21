-- Custom migration: items and item_actions are partitioned parents that Drizzle
-- cannot manage. Adds the table-standard columns (signals-dpg#1093); columns
-- added on the parent reach every partition.
-- items.created_by stays the owner account (uuid, signals-dpg#1045).
-- *_by columns are nullable: rows written before this migration have no
-- recorded writer, and a guessed one would be a false audit trail.
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "updated_by" text;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "item_actions" ADD COLUMN IF NOT EXISTS "created_by" text;--> statement-breakpoint
ALTER TABLE "item_actions" ADD COLUMN IF NOT EXISTS "updated_by" text;--> statement-breakpoint
ALTER TABLE "item_actions" ADD COLUMN IF NOT EXISTS "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
-- The creator of an action is in its own row: the acting org's service
-- account for an action on behalf, else the source profile's owner.
-- updated_by is not backfilled: no column says who made the last change
-- (a retire cancel does not bump update_count).
UPDATE "item_actions" SET "created_by" = 'account:' || COALESCE("performed_by_service_user_id", "source_item_owner")::text WHERE "created_by" IS NULL AND COALESCE("performed_by_service_user_id", "source_item_owner") IS NOT NULL;--> statement-breakpoint
-- Serves the foreign key to organization.
CREATE INDEX IF NOT EXISTS "item_actions_performed_by_org_idx" ON "item_actions" ("performed_by_org_id");
