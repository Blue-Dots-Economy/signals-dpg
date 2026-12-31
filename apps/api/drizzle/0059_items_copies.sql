-- Custom migration: records copied from other Blue Dots exchanges are stored in
-- items and indexed in item_search, like local records.
--
-- A copy has item_network = the id of the exchange it was copied from (its own
-- partition, created at runtime by signals-search), created_by = the system
-- account and expires_at set; a local record has expires_at NULL.
--
-- items.created_by stays NOT NULL with its foreign key, so the system account
-- is seeded here: a service account with no contact, organization membership,
-- API key or login. Its id is SYSTEM_USER_ID in @dpg/database and in
-- signals-search.
--
-- A database that ran the exchange release first already has the column and the
-- account (migrate.mjs moves its old 'system' user), so both steps are
-- skipped there.
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "expires_at" timestamptz;--> statement-breakpoint
COMMENT ON COLUMN "items"."expires_at" IS 'When a copy of another exchange''s record stops being shown and may be deleted; null for this exchange''s own records. Written by signals-search. Personal data: none.';--> statement-breakpoint
INSERT INTO "users" ("id", "account_type", "created_by", "updated_by")
VALUES ('00000000-0000-4000-8000-000000000001', 'service', 'service:migration', 'service:migration')
ON CONFLICT ("id") DO NOTHING;
