ALTER TABLE "item_verification" ADD COLUMN "created_by" text;--> statement-breakpoint
ALTER TABLE "item_verification" ADD COLUMN "updated_by" text;--> statement-breakpoint
ALTER TABLE "item_verification" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;