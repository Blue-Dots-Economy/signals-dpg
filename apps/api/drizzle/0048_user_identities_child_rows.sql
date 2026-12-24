DROP INDEX "user_identities_user_idx";--> statement-breakpoint
ALTER TABLE "user_identities" DROP CONSTRAINT "user_identities_pkey";--> statement-breakpoint
ALTER TABLE "user_identities" ADD COLUMN "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "user_identities" ADD COLUMN "role" text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "user_identities" ADD COLUMN "subject_contact_id" uuid;--> statement-breakpoint
ALTER TABLE "user_identities" ADD COLUMN "label_enc" text;--> statement-breakpoint
ALTER TABLE "user_identities" ADD COLUMN "label_hash" text;--> statement-breakpoint
ALTER TABLE "profile_contact" ADD COLUMN "subject_identity_id" uuid;--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_subject_contact_id_contact_id_fk" FOREIGN KEY ("subject_contact_id") REFERENCES "public"."contact"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_contact" ADD CONSTRAINT "profile_contact_subject_identity_id_user_identities_id_fk" FOREIGN KEY ("subject_identity_id") REFERENCES "public"."user_identities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_identities_owner_unique" ON "user_identities" USING btree ("provider","subject") WHERE "user_identities"."role" = 'owner';--> statement-breakpoint
CREATE UNIQUE INDEX "user_identities_child_name_unique" ON "user_identities" USING btree ("provider","subject","label_hash") WHERE "user_identities"."role" = 'child';--> statement-breakpoint
CREATE INDEX "user_identities_user_role_idx" ON "user_identities" USING btree ("user_id","role");--> statement-breakpoint
CREATE INDEX "user_identities_subject_contact_idx" ON "user_identities" USING btree ("subject_contact_id");--> statement-breakpoint
CREATE INDEX "profile_contact_subject_identity_idx" ON "profile_contact" USING btree ("subject_identity_id");--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_role_chk" CHECK ("user_identities"."role" IN ('owner', 'child'));--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_child_fields_chk" CHECK (("user_identities"."role" = 'child' AND "user_identities"."subject_contact_id" IS NOT NULL AND "user_identities"."label_enc" IS NOT NULL AND "user_identities"."label_hash" IS NOT NULL)
        OR ("user_identities"."role" = 'owner' AND "user_identities"."subject_contact_id" IS NULL AND "user_identities"."label_enc" IS NULL AND "user_identities"."label_hash" IS NULL));--> statement-breakpoint
ALTER TABLE "profile_contact" ADD CONSTRAINT "profile_contact_subject_identity_chk" CHECK ("profile_contact"."subject_identity_id" IS NULL OR "profile_contact"."role" = 'subject');