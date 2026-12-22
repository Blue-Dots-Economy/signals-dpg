-- Custom migration: items and item_actions are partitioned parents that Drizzle
-- cannot manage. Adds the table-standard columns (signals-dpg#1093); columns
-- added on the parent reach every partition.
-- items.created_by stays the owner account (uuid, signals-dpg#1045).
-- *_by columns are nullable and not backfilled: rows written before this
-- migration have no recorded writer, and a guessed one would be a false audit
-- trail. The constant defaults make every ADD COLUMN metadata-only.
-- Fail fast rather than queue every items/item_actions query behind a
-- blocked ACCESS EXCLUSIVE lock (holds for the rest of the migrate run).
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "updated_by" text;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "item_actions" ADD COLUMN IF NOT EXISTS "created_by" text;--> statement-breakpoint
ALTER TABLE "item_actions" ADD COLUMN IF NOT EXISTS "updated_by" text;--> statement-breakpoint
ALTER TABLE "item_actions" ADD COLUMN IF NOT EXISTS "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
-- Serves the foreign key to organization. Plain, not CONCURRENTLY: a
-- partitioned parent cannot build one concurrently.
CREATE INDEX IF NOT EXISTS "item_actions_performed_by_org_idx" ON "item_actions" ("performed_by_org_id");
