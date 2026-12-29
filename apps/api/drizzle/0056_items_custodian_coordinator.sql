-- Custom migration: items and item_actions are partitioned parents that Drizzle
-- cannot manage. custodian_org_id and performed_by_org_id now hold aggregator-dpg
-- organisation ids, which have no row in "organization", so their foreign keys go.
ALTER TABLE "items" DROP CONSTRAINT IF EXISTS "items_custodian_org_id_organization_id_fk";--> statement-breakpoint
ALTER TABLE "item_actions" DROP CONSTRAINT IF EXISTS "item_actions_performed_by_org_id_organization_id_fk";--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "custodian_coordinator_id" uuid;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "items_custodian_coordinator_idx" ON "items" ("custodian_coordinator_id", "item_domain");--> statement-breakpoint
COMMENT ON COLUMN "items"."custodian_org_id" IS 'The aggregator-dpg organisation (organisations.id) that looks after this profile; null when none does.';--> statement-breakpoint
COMMENT ON COLUMN "items"."custodian_coordinator_id" IS 'The aggregator-dpg coordinator (users.id) that looks after this profile; null when none does.';
--> statement-breakpoint
COMMENT ON COLUMN "users"."onboarded_by_coordinator_id" IS 'The aggregator-dpg coordinator (users.id) that brought this person in; null when none did.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."onboarded_by_coordinator_id" IS 'The profile''s custodian_coordinator_id when these metrics were computed.';
