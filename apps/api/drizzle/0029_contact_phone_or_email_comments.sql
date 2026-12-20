-- Comments the table standard requires (docs/standards/table-standard.md).
-- Drizzle cannot declare comments, so they live in this custom migration.
COMMENT ON TABLE "contact" IS 'One row per person''s phone or email: what finds and reaches them. Phone and email are encrypted; at least one is set.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."phone_enc" IS 'E.164 phone. Encrypted with the PII key. Null for an email-only contact.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."phone_hash" IS 'Keyed hash of the E.164 phone, used to find the contact. Unique when set.';
