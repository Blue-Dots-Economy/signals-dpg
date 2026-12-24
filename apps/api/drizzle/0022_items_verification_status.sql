-- A constant default makes ADD COLUMN a catalogue-only change, so no partition is rewritten.
ALTER TABLE items ADD COLUMN IF NOT EXISTS verification_status text NOT NULL DEFAULT 'pending';
--> statement-breakpoint
ALTER TABLE items ADD COLUMN IF NOT EXISTS source_id text;
--> statement-breakpoint
ALTER TABLE items DROP CONSTRAINT IF EXISTS items_verification_status_chk;
--> statement-breakpoint
ALTER TABLE items ADD CONSTRAINT items_verification_status_chk CHECK (verification_status IN ('pending', 'verified'));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS items_live_verification_status_idx
  ON items (item_network, item_domain, item_type, verification_status)
  WHERE lifecycle_status = 'live';
