-- Custom migration: item_actions is a partitioned parent that Drizzle cannot manage.
-- Both columns hold aggregator-dpg users.id, which has no row here, so no foreign key.
-- Fail fast rather than queue every item_actions query behind a blocked ACCESS
-- EXCLUSIVE lock (holds for the rest of the migrate run).
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "item_actions" ADD COLUMN IF NOT EXISTS "performed_by_coordinator_id" uuid;--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."performed_by_coordinator_id" IS 'The aggregator-dpg coordinator (users.id) who made the request for performed_by_org_id; written once, null for an organisation-wide, network service or self-acted request, and for rows older than this column.';--> statement-breakpoint
COMMENT ON COLUMN "users"."onboarded_by_coordinator_id" IS 'The aggregator-dpg coordinator (users.id) in onboarded_by_org_id who brought the person in; written once, null when there is no such organisation or coordinator, and for rows older than this column.';
