-- Custom migration: items is a partitioned parent that Drizzle cannot manage.
-- Every profile gets a custodian org next to its owner account. The column,
-- foreign key and index on the parent cover every partition. The backfill takes
-- the owner account's onboarding org, the same value a create stores.
ALTER TABLE "items" ADD COLUMN "custodian_org_id" text;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_custodian_org_id_organization_id_fk" FOREIGN KEY ("custodian_org_id") REFERENCES "organization"("id") ON DELETE NO ACTION;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "items_custodian_org_idx" ON "items" ("custodian_org_id", "item_domain");--> statement-breakpoint
COMMENT ON COLUMN "items"."custodian_org_id" IS 'The org that looks after this profile; null when no org does.';--> statement-breakpoint
UPDATE items i SET custodian_org_id = u.onboarded_by_org_id FROM users u WHERE u.id = i.created_by AND i.custodian_org_id IS NULL;
