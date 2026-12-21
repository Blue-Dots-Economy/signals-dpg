ALTER TABLE "aggregator_default_audit" ALTER COLUMN "changed_at" SET DATA TYPE timestamp with time zone;--> statement-breakpoint
ALTER TABLE "aggregator_default_audit" ALTER COLUMN "changed_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "organization" ALTER COLUMN "created_at" SET DATA TYPE timestamp with time zone;--> statement-breakpoint
ALTER TABLE "consent_record" ALTER COLUMN "accepted_at" SET DATA TYPE timestamp with time zone;--> statement-breakpoint
ALTER TABLE "consent_record" ALTER COLUMN "created_at" SET DATA TYPE timestamp with time zone;--> statement-breakpoint
ALTER TABLE "consent_record" ALTER COLUMN "created_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "item_metrics" ALTER COLUMN "profile_created_at" SET DATA TYPE timestamp with time zone;--> statement-breakpoint
ALTER TABLE "item_metrics" ALTER COLUMN "profile_last_updated_at" SET DATA TYPE timestamp with time zone;--> statement-breakpoint
ALTER TABLE "item_metrics" ALTER COLUMN "last_computed_at" SET DATA TYPE timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pii_reveal_audit" ALTER COLUMN "viewed_at" SET DATA TYPE timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pii_reveal_audit" ALTER COLUMN "viewed_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "aggregator_default_audit" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "source_version" integer;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pii_reveal_audit" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;