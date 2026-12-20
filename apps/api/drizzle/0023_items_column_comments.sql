-- Comments the table standard requires (docs/standards/table-standard.md).
-- Drizzle cannot declare comments, so they live in this custom migration.
COMMENT ON COLUMN "items"."source_id" IS 'Bulk upload that created this draft profile; null for every other create path.';--> statement-breakpoint
COMMENT ON COLUMN "items"."verification_status" IS 'Copy of the active item_verification status, kept on the profile for reads.';
