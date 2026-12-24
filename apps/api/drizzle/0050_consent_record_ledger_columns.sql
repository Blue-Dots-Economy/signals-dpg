DROP INDEX "consent_record_profile_creation_unique";--> statement-breakpoint
ALTER TABLE "consent_record" ADD COLUMN "decision" text DEFAULT 'given' NOT NULL;--> statement-breakpoint
ALTER TABLE "consent_record" ADD COLUMN "given_by" text DEFAULT 'self' NOT NULL;--> statement-breakpoint
ALTER TABLE "consent_record" ADD COLUMN "variant" text;--> statement-breakpoint
ALTER TABLE "consent_record" ADD COLUMN "actor_account_id" uuid;--> statement-breakpoint
ALTER TABLE "consent_record" ADD COLUMN "actor_client_id" text;--> statement-breakpoint
ALTER TABLE "consent_record" ADD COLUMN "on_behalf_org_id" text;--> statement-breakpoint
ALTER TABLE "consent_record" ADD COLUMN "channel" text;--> statement-breakpoint
ALTER TABLE "consent_record" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "consent_record" ADD CONSTRAINT "consent_record_actor_account_id_users_id_fk" FOREIGN KEY ("actor_account_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "consent_record" ADD CONSTRAINT "consent_record_on_behalf_org_id_organization_id_fk" FOREIGN KEY ("on_behalf_org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "consent_record_latest_idx" ON "consent_record" USING btree ("user_id","network","consent_category","item_id","action_type","action_stage","given_by","seq");--> statement-breakpoint
CREATE INDEX "consent_record_actor_account_idx" ON "consent_record" USING btree ("actor_account_id");--> statement-breakpoint
CREATE INDEX "consent_record_on_behalf_org_idx" ON "consent_record" USING btree ("on_behalf_org_id");