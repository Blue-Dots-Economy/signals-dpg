-- Custom migration: items is a partitioned parent that Drizzle cannot manage, so
-- the profile side of profile_contact is keyed here. A foreign key into a
-- partitioned table must name a unique key of it, and items' only one is its
-- primary key, so the link carries all four columns. Retiring keeps the item
-- row; deleting it removes its links.
ALTER TABLE "profile_contact" ADD CONSTRAINT "profile_contact_item_fk" FOREIGN KEY ("item_id", "item_network", "item_domain", "item_type") REFERENCES "items" ("item_id", "item_network", "item_domain", "item_type") ON DELETE CASCADE;--> statement-breakpoint
COMMENT ON TABLE "profile_contact" IS 'Contacts a profile names, such as a job posting''s hiring manager, with their role. Kept in step with the profile fields the domain declares in named_contacts.';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."id" IS 'Link id (uuid v7).';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."item_id" IS 'Profile item id.';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."item_network" IS 'Profile network; part of the items key.';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."item_domain" IS 'Profile domain; part of the items key.';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."item_type" IS 'Profile item type; part of the items key.';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."contact_id" IS 'The named contact. A contact is deleted only when no account and no link uses it.';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."role" IS 'Role of the contact on the profile, from named_contacts (lower snake case).';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."created_at" IS 'When the link was added.';--> statement-breakpoint
COMMENT ON COLUMN "profile_contact"."created_by" IS 'Who caused the link: account:<uuid> or service:<client_id>.';
