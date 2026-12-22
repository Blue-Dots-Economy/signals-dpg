ALTER TABLE "pii_reveal_audit" ALTER COLUMN "action_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "pii_reveal_audit" ALTER COLUMN "revealed_action_type" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "pii_reveal_audit" ALTER COLUMN "revealed_action_status_at_view" DROP NOT NULL;