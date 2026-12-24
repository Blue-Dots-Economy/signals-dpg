-- Custom migration: table-standard comments for pii_reveal_audit now that it
-- also records item reads with reveal (signals-dpg#1060), whose action columns
-- are null. Drizzle cannot declare comments.
COMMENT ON TABLE "pii_reveal_audit" IS 'Ledger of personal-data reveals: one row per revealed profile (action contact details, exports, item reads with reveal), insert only. Retention: kept until telemetry takes over this record.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."action_id" IS 'Action whose contact details were revealed; null for an item read with reveal.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."revealed_action_type" IS 'Interaction type of the action, e.g. connect; null for an item read with reveal.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."revealed_action_status_at_view" IS 'Status of the action when the details were shown; null for an item read with reveal.';
