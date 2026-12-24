ALTER TABLE "item_verification" DROP CONSTRAINT "item_verification_status_allowed";--> statement-breakpoint
DROP INDEX "item_verification_active_idx";--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "issuer_org_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "issuer_did" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "issuer_name" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "verified_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "source" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "signed_record" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "issued_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "signature_checked_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ADD COLUMN "id" uuid;--> statement-breakpoint
ALTER TABLE "item_verification" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "item_verification_current_idx" ON "item_verification" USING btree ("item_id") WHERE "item_verification"."record_status" IN ('pending', 'active');--> statement-breakpoint
CREATE INDEX "item_verification_item_idx" ON "item_verification" USING btree ("item_id","network","domain","item_type");--> statement-breakpoint
CREATE INDEX "item_verification_needs_review_idx" ON "item_verification" USING btree ("item_id") WHERE "item_verification"."needs_review";--> statement-breakpoint
ALTER TABLE "item_verification" ADD CONSTRAINT "item_verification_id_unique" UNIQUE("id");--> statement-breakpoint
ALTER TABLE "item_verification" ADD CONSTRAINT "item_verification_status_allowed" CHECK ("item_verification"."record_status" IN ('pending', 'active', 'superseded', 'invalid'));