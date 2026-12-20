DROP INDEX "contact_phone_hash_unique";--> statement-breakpoint
ALTER TABLE "contact" ALTER COLUMN "phone_enc" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "contact" ALTER COLUMN "phone_hash" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_phone_hash_unique" ON "contact" USING btree ("phone_hash") WHERE "contact"."phone_hash" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "contact" ADD CONSTRAINT "contact_phone_or_email_chk" CHECK ("contact"."phone_hash" IS NOT NULL OR "contact"."email_hash" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "contact" ADD CONSTRAINT "contact_phone_pair_chk" CHECK (("contact"."phone_enc" IS NULL) = ("contact"."phone_hash" IS NULL));--> statement-breakpoint
ALTER TABLE "contact" ADD CONSTRAINT "contact_email_pair_chk" CHECK (("contact"."email_enc" IS NULL) = ("contact"."email_hash" IS NULL));