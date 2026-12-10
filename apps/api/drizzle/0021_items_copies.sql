-- Custom migration: records copied from other Blue Dots exchanges are stored in
-- items and indexed in item_search, like local records (exchange-adapter plan
-- R1.3-R1.4-Single-Table-Revision, T1-T7).
--
-- A copy has item_network = the id of the exchange it was copied from (its own
-- partition, created at runtime by signals-search), created_by = 'system' and
-- expires_at set; a local record has expires_at NULL. items.created_by stays
-- NOT NULL with its foreign key, so the 'system' user row is seeded here. It
-- stands for "created by an internal system": no organization membership, no
-- API key, no login and no email or phone, so no lookup by identifier finds it.

ALTER TABLE items ADD COLUMN IF NOT EXISTS expires_at timestamptz;
--> statement-breakpoint
INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
VALUES ('system', 'System', NULL, false, now(), now())
ON CONFLICT (id) DO NOTHING;
