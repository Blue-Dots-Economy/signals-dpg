-- Custom migration: timestamp to timestamptz on the kept tables (signals-dpg#1094).
-- The stored values are UTC wall-clock times: the app writes them as UTC
-- instants (Drizzle sends toISOString()) and the defaults ran with the server
-- time zone at UTC. A plain type change would read them in the session time
-- zone, so the conversion names UTC explicitly. The next (generated) migration
-- repeats the type change, which is then a no-op.
--
-- Each ALTER rewrites its table under an ACCESS EXCLUSIVE lock held until the
-- migrate batch commits. lock_timeout makes a blocked migrate fail fast
-- instead of queueing every request on these tables behind it.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "consent_record"
  ALTER COLUMN "accepted_at" TYPE timestamptz USING "accepted_at" AT TIME ZONE 'UTC',
  ALTER COLUMN "created_at" TYPE timestamptz USING "created_at" AT TIME ZONE 'UTC';--> statement-breakpoint
ALTER TABLE "item_metrics"
  ALTER COLUMN "profile_created_at" TYPE timestamptz USING "profile_created_at" AT TIME ZONE 'UTC',
  ALTER COLUMN "profile_last_updated_at" TYPE timestamptz USING "profile_last_updated_at" AT TIME ZONE 'UTC',
  ALTER COLUMN "last_computed_at" TYPE timestamptz USING "last_computed_at" AT TIME ZONE 'UTC';--> statement-breakpoint
ALTER TABLE "organization"
  ALTER COLUMN "created_at" TYPE timestamptz USING "created_at" AT TIME ZONE 'UTC';--> statement-breakpoint
ALTER TABLE "pii_reveal_audit"
  ALTER COLUMN "viewed_at" TYPE timestamptz USING "viewed_at" AT TIME ZONE 'UTC';--> statement-breakpoint
ALTER TABLE "aggregator_default_audit"
  ALTER COLUMN "changed_at" TYPE timestamptz USING "changed_at" AT TIME ZONE 'UTC';
