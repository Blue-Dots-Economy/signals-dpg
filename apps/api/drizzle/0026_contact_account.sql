CREATE TYPE "public"."account_type" AS ENUM('participant', 'service');--> statement-breakpoint
CREATE TABLE "contact" (
	"id" uuid PRIMARY KEY NOT NULL,
	"phone_enc" text NOT NULL,
	"phone_hash" text NOT NULL,
	"email_enc" text,
	"email_hash" text,
	"phone_verified_at" timestamp with time zone,
	"email_verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_identities" (
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	CONSTRAINT "user_identities_pkey" PRIMARY KEY("provider","subject")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_type" "account_type" NOT NULL,
	"name_enc" text,
	"contact_id" uuid,
	"age" integer,
	"domains" text[],
	"role" text,
	"banned" boolean DEFAULT false NOT NULL,
	"ban_reason" text,
	"ban_expires" timestamp with time zone,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"onboarded_by_org_id" text,
	"onboarded_by_default" boolean DEFAULT false NOT NULL,
	"onboarded_via" text,
	"onboarded_source_id" text,
	"onboarded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "users_contact_required_chk" CHECK ("users"."account_type" = 'service' OR "users"."contact_id" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_contact_id_contact_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contact"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_onboarded_by_org_id_organization_id_fk" FOREIGN KEY ("onboarded_by_org_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_phone_hash_unique" ON "contact" USING btree ("phone_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "contact_email_hash_unique" ON "contact" USING btree ("email_hash") WHERE "contact"."email_hash" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_identities_user_idx" ON "user_identities" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_contact_type_unique" ON "users" USING btree ("contact_id","account_type");--> statement-breakpoint
CREATE INDEX "users_onboarded_by_org_idx" ON "users" USING btree ("onboarded_by_org_id");