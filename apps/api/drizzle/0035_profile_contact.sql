CREATE TABLE "profile_contact" (
	"id" uuid PRIMARY KEY NOT NULL,
	"item_id" uuid NOT NULL,
	"item_network" text NOT NULL,
	"item_domain" text NOT NULL,
	"item_type" text NOT NULL,
	"contact_id" uuid NOT NULL,
	"role" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	CONSTRAINT "profile_contact_role_chk" CHECK ("profile_contact"."role" ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
ALTER TABLE "profile_contact" ADD CONSTRAINT "profile_contact_contact_id_contact_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contact"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "profile_contact_item_contact_role_unique" ON "profile_contact" USING btree ("item_id","item_network","item_domain","item_type","contact_id","role");--> statement-breakpoint
CREATE INDEX "profile_contact_contact_idx" ON "profile_contact" USING btree ("contact_id");