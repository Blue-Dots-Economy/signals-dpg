-- Custom migration: give existing ledger rows their real created_at
-- (signals-dpg#1094). 0041 added the column with DEFAULT now(), which stamped
-- every existing row with the migration time. Each row's event time is the
-- moment it was written, so copy it across. One-off data fix inside the
-- migration, not an app update path: both tables stay insert-only.
UPDATE "pii_reveal_audit" SET "created_at" = "viewed_at" WHERE "created_at" <> "viewed_at";--> statement-breakpoint
UPDATE "aggregator_default_audit" SET "created_at" = "changed_at" WHERE "created_at" <> "changed_at";
