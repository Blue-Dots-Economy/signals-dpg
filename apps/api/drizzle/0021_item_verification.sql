CREATE TABLE "item_verification" (
	"record_id" text PRIMARY KEY NOT NULL,
	"network" text NOT NULL,
	"domain" text NOT NULL,
	"item_type" text NOT NULL,
	"item_id" uuid NOT NULL,
	"level" text NOT NULL,
	"record_type" text NOT NULL,
	"credential_service" text NOT NULL,
	"issuer_org_id" text NOT NULL,
	"issuer_did" text NOT NULL,
	"issuer_name" text NOT NULL,
	"verified_by" text NOT NULL,
	"source" text NOT NULL,
	"upload_id" text,
	"record_status" text NOT NULL,
	"status_reason" text,
	"changed_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"fields_to_check_again" text[] DEFAULT '{}'::text[] NOT NULL,
	"attributes" jsonb NOT NULL,
	"normalisation_version" integer NOT NULL,
	"hash_key_version" integer NOT NULL,
	"signed_record" jsonb NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"signature_checked_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_verification_status_allowed" CHECK ("item_verification"."record_status" IN ('active', 'superseded', 'invalid')),
	CONSTRAINT "item_verification_source_allowed" CHECK ("item_verification"."source" IN ('individual', 'bulk_upload')),
	CONSTRAINT "item_verification_level_allowed" CHECK ("item_verification"."level" IN ('verification'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "item_verification_active_idx" ON "item_verification" USING btree ("item_id") WHERE "item_verification"."record_status" = 'active';--> statement-breakpoint
CREATE INDEX "item_verification_last_invalid_idx" ON "item_verification" USING btree ("item_id","updated_at" DESC NULLS LAST) WHERE "item_verification"."record_status" = 'invalid';