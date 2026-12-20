-- Comments the table standard requires (docs/standards/table-standard.md).
-- Drizzle cannot declare comments, so they live in this custom migration.
COMMENT ON TABLE "contact" IS 'One row per phone number: what finds and reaches a person. Phone and email are encrypted.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."id" IS 'Contact id (uuid v7).';--> statement-breakpoint
COMMENT ON COLUMN "contact"."phone_enc" IS 'E.164 phone. Encrypted with the PII key.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."phone_hash" IS 'Keyed hash of the E.164 phone, used to find the contact. Unique.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."email_enc" IS 'Email, lowercased and trimmed. Encrypted with the PII key.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."email_hash" IS 'Keyed hash of the email, used to find the contact. Unique when set.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."phone_verified_at" IS 'When the phone was last verified; null if never.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."email_verified_at" IS 'When the email was last verified; null if never.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."created_at" IS 'When the row was created.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."created_by" IS 'Who created the row: account:<uuid> or service:<client_id>.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."updated_at" IS 'When the row was last updated.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."updated_by" IS 'Who last updated the row: account:<uuid> or service:<client_id>.';--> statement-breakpoint
COMMENT ON COLUMN "contact"."version" IS 'Row version, incremented on every update; returned as the ETag.';--> statement-breakpoint
COMMENT ON TABLE "users" IS 'One account per contact per account type. Service accounts have no contact.';--> statement-breakpoint
COMMENT ON COLUMN "users"."id" IS 'Account id (uuid v7).';--> statement-breakpoint
COMMENT ON COLUMN "users"."account_type" IS 'participant (a person) or service (an integrating service).';--> statement-breakpoint
COMMENT ON COLUMN "users"."name_enc" IS 'The persons name. Encrypted with the PII key.';--> statement-breakpoint
COMMENT ON COLUMN "users"."contact_id" IS 'The contact this account belongs to; required unless account_type is service.';--> statement-breakpoint
COMMENT ON COLUMN "users"."age" IS 'Age given at registration; used for under-18 rules.';--> statement-breakpoint
COMMENT ON COLUMN "users"."domains" IS 'Network domains the account may create profiles in.';--> statement-breakpoint
COMMENT ON COLUMN "users"."role" IS 'Local admin role; removed when roles come from the token.';--> statement-breakpoint
COMMENT ON COLUMN "users"."banned" IS 'Whether the account is banned.';--> statement-breakpoint
COMMENT ON COLUMN "users"."ban_reason" IS 'Why the account was banned.';--> statement-breakpoint
COMMENT ON COLUMN "users"."ban_expires" IS 'When the ban ends; null for a permanent ban.';--> statement-breakpoint
COMMENT ON COLUMN "users"."tags" IS 'Support and operations markers (is_test, app_first_login_at).';--> statement-breakpoint
COMMENT ON COLUMN "users"."onboarded_by_org_id" IS 'Org that onboarded the account; written once.';--> statement-breakpoint
COMMENT ON COLUMN "users"."onboarded_by_default" IS 'True when the onboarding org was the default aggregator.';--> statement-breakpoint
COMMENT ON COLUMN "users"."onboarded_via" IS 'Channel the account was onboarded through.';--> statement-breakpoint
COMMENT ON COLUMN "users"."onboarded_source_id" IS 'Id of the onboarding record in the callers system.';--> statement-breakpoint
COMMENT ON COLUMN "users"."onboarded_at" IS 'When the account was onboarded.';--> statement-breakpoint
COMMENT ON COLUMN "users"."created_at" IS 'When the row was created.';--> statement-breakpoint
COMMENT ON COLUMN "users"."created_by" IS 'Who created the row: account:<uuid> or service:<client_id>.';--> statement-breakpoint
COMMENT ON COLUMN "users"."updated_at" IS 'When the row was last updated.';--> statement-breakpoint
COMMENT ON COLUMN "users"."updated_by" IS 'Who last updated the row: account:<uuid> or service:<client_id>.';--> statement-breakpoint
COMMENT ON COLUMN "users"."version" IS 'Row version, incremented on every update; returned as the ETag.';--> statement-breakpoint
COMMENT ON TABLE "user_identities" IS 'One row per sign-in method, mapping a provider subject to one account.';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."provider" IS 'Identity provider; keycloak today.';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."subject" IS 'The providers subject id (the Keycloak sub).';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."user_id" IS 'The account this identity signs in to.';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."created_at" IS 'When the row was created.';--> statement-breakpoint
COMMENT ON COLUMN "user_identities"."created_by" IS 'Who created the row: account:<uuid> or service:<client_id>.';