-- Custom migration: table-standard comments for the child rows on
-- user_identities and the profile-to-child link on profile_contact. Drizzle
-- cannot declare comments.
COMMENT ON TABLE "user_identities" IS 'One row per sign-in method. An owner row maps a provider subject to its account; a child row maps the same subject to one child of that account.';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."id" IS 'Identity row id (uuid v7; rows from before this column have a v4 id).';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."role" IS 'owner (the account holder) or child (a child the account holder looks after).';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."subject_contact_id" IS 'Child rows only: the contact the child signs in with (their own, or the account holder''s when the phone is shared). The one edit this link row takes: moved to the surviving contact when two contacts merge.';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."label_enc" IS 'Child rows only: the child''s name. Encrypted with the PII key.';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."label_hash" IS 'Child rows only: keyed hash of the trimmed, case-folded name, unique per subject.';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."subject_identity_id" IS 'Subject rows only: the child identity row the profile belongs to; null when it is not tied to a child.';
