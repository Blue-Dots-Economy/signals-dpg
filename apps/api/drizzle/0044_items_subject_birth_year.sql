-- Custom migration: items is a partitioned parent that Drizzle cannot manage.
-- A profile whose subject is not its owner (a minor whose guardian's account
-- owns the profile, signals-dpg#1095) records the subject's birth year. Null
-- means the owner is the subject. The column on the parent reaches every
-- partition; no backfill here (adhoc-scripts sets it for moved profiles).
-- Fail fast rather than queue every items query behind a blocked ACCESS
-- EXCLUSIVE lock (holds for the rest of the migrate run).
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "subject_birth_year" smallint
  CONSTRAINT "items_subject_birth_year_chk" CHECK ("subject_birth_year" BETWEEN 1900 AND 2100);--> statement-breakpoint
COMMENT ON COLUMN "items"."subject_birth_year" IS 'Birth year of the profile''s subject when the subject is not the owner (a minor whose guardian owns the profile). Null when the owner is the subject.';
