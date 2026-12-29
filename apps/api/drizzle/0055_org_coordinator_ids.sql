ALTER TABLE "consent_record" DROP CONSTRAINT "consent_record_on_behalf_org_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_onboarded_by_org_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "item_metrics" DROP CONSTRAINT "item_metrics_onboarded_by_org_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "onboarded_by_coordinator_id" uuid;--> statement-breakpoint
ALTER TABLE "item_metrics" ADD COLUMN "onboarded_by_coordinator_id" uuid;