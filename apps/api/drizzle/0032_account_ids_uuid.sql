-- Custom migration: the 13 account-id columns become uuid. drizzle-kit emits
-- text -> uuid without the USING cast Postgres needs, so the type changes are
-- hand-written here; the generated migration after this one repeats them as
-- no-ops and adds the foreign keys of the Drizzle-managed tables.
-- items and item_actions are partitioned parents that Drizzle cannot manage, so
-- their foreign keys and the index serving one of them are added here too. A
-- type change, constraint or index on a partitioned parent covers every partition.
-- The *_item_owner columns get no foreign key: on /network/action/perform they
-- name an account on another instance.
-- migrate.mjs copies the accounts out of "user" and strips "usr_" just before
-- this migration (HOLD_BEFORE_TAG), so every value here casts.
-- The next migration drops "user". A row an old API pod wrote or edited after
-- the copy would be lost, so refuse while one exists. Re-running the deploy
-- copies a new row; an edit has to be carried over by hand first. The copy
-- sets users.updated_at to the old row's updated_at, so a later old-row value
-- means an edit. Only ids go in the message.
DO $$
DECLARE
  missing int;
  missing_ids text;
  changed int;
  changed_ids text;
BEGIN
  IF to_regclass('"user"') IS NULL THEN
    RETURN;
  END IF;
  SELECT count(*), string_agg(id, ', ') FILTER (WHERE rn <= 5)
    INTO missing, missing_ids
    FROM (SELECT u.id, row_number() OVER (ORDER BY u.id) AS rn
            FROM "user" u
           WHERE NOT EXISTS (SELECT 1 FROM user_identities i WHERE i.provider = 'keycloak' AND i.subject = u.id)) m;
  SELECT count(*), string_agg(id, ', ') FILTER (WHERE rn <= 5)
    INTO changed, changed_ids
    FROM (SELECT u.id, row_number() OVER (ORDER BY u.id) AS rn
            FROM "user" u
            JOIN user_identities i ON i.provider = 'keycloak' AND i.subject = u.id
            JOIN users a ON a.id = i.user_id
           WHERE u.updated_at AT TIME ZONE 'UTC' > a.updated_at) c;
  IF missing > 0 OR changed > 0 THEN
    RAISE EXCEPTION 'account cut-over: "user" was written after the copy; "user" is kept and nothing was changed. % "user" rows have no account (%). % "user" rows changed after the copy (%). Stop every API pod, then re-run the deploy; carry an edit over to the new account tables by hand first.',
      missing, coalesce(missing_ids, 'none'), changed, coalesce(changed_ids, 'none');
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "items" ALTER COLUMN "created_by" SET DATA TYPE uuid USING "created_by"::uuid;--> statement-breakpoint
ALTER TABLE "item_actions" ALTER COLUMN "performed_by_service_user_id" SET DATA TYPE uuid USING "performed_by_service_user_id"::uuid;--> statement-breakpoint
ALTER TABLE "item_actions" ALTER COLUMN "source_item_owner" SET DATA TYPE uuid USING "source_item_owner"::uuid;--> statement-breakpoint
ALTER TABLE "item_actions" ALTER COLUMN "target_item_owner" SET DATA TYPE uuid USING "target_item_owner"::uuid;--> statement-breakpoint
ALTER TABLE "action_events" ALTER COLUMN "source_item_owner" SET DATA TYPE uuid USING "source_item_owner"::uuid;--> statement-breakpoint
ALTER TABLE "action_events" ALTER COLUMN "target_item_owner" SET DATA TYPE uuid USING "target_item_owner"::uuid;--> statement-breakpoint
ALTER TABLE "member" ALTER COLUMN "user_id" SET DATA TYPE uuid USING "user_id"::uuid;--> statement-breakpoint
ALTER TABLE "apikey" ALTER COLUMN "user_id" SET DATA TYPE uuid USING "user_id"::uuid;--> statement-breakpoint
ALTER TABLE "consent_record" ALTER COLUMN "user_id" SET DATA TYPE uuid USING "user_id"::uuid;--> statement-breakpoint
ALTER TABLE "minor_guardian" ALTER COLUMN "user_id" SET DATA TYPE uuid USING "user_id"::uuid;--> statement-breakpoint
ALTER TABLE "pii_reveal_audit" ALTER COLUMN "viewer_user_id" SET DATA TYPE uuid USING "viewer_user_id"::uuid;--> statement-breakpoint
ALTER TABLE "pii_reveal_audit" ALTER COLUMN "revealed_item_owner" SET DATA TYPE uuid USING "revealed_item_owner"::uuid;--> statement-breakpoint
ALTER TABLE "item_metrics" ALTER COLUMN "owner_user_id" SET DATA TYPE uuid USING "owner_user_id"::uuid;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE NO ACTION;--> statement-breakpoint
ALTER TABLE "item_actions" ADD CONSTRAINT "item_actions_performed_by_service_user_id_users_id_fk" FOREIGN KEY ("performed_by_service_user_id") REFERENCES "users"("id") ON DELETE NO ACTION;--> statement-breakpoint
CREATE INDEX "item_actions_performed_by_service_user_idx" ON "item_actions" ("performed_by_service_user_id");--> statement-breakpoint
COMMENT ON COLUMN "items"."created_by" IS 'The account that owns the item.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."performed_by_service_user_id" IS 'The service account that performed the action for a participant; null when the participant acted.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."source_item_owner" IS 'Account that owns the source item. No foreign key: it may be an account on another instance.';--> statement-breakpoint
COMMENT ON COLUMN "item_actions"."target_item_owner" IS 'Account that owns the target item. No foreign key: it may be an account on another instance.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."source_item_owner" IS 'Account that owns the source item. No foreign key: it may be an account on another instance.';--> statement-breakpoint
COMMENT ON COLUMN "action_events"."target_item_owner" IS 'Account that owns the target item. No foreign key: it may be an account on another instance.';--> statement-breakpoint
COMMENT ON COLUMN "member"."user_id" IS 'The member account.';--> statement-breakpoint
COMMENT ON COLUMN "apikey"."user_id" IS 'The account the key authenticates as.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."user_id" IS 'The account that gave the consent.';--> statement-breakpoint
COMMENT ON COLUMN "minor_guardian"."user_id" IS 'The ward account.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."viewer_user_id" IS 'The account that viewed the contact details.';--> statement-breakpoint
COMMENT ON COLUMN "pii_reveal_audit"."revealed_item_owner" IS 'The account whose contact details were shown.';--> statement-breakpoint
COMMENT ON COLUMN "item_metrics"."owner_user_id" IS 'The account that owns the item.';
