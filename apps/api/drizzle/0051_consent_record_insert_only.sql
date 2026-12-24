-- Custom migration: fills the new consent_record columns from what older rows
-- already say, adds their table-standard comments, then makes the ledger
-- insert only. The fill runs first because once the trigger exists no row can
-- be updated again.
UPDATE "consent_record" SET "given_by" = 'guardian' WHERE "source" = 'guardian';--> statement-breakpoint
UPDATE "consent_record" SET "variant" = "metadata"->>'variant'
 WHERE "variant" IS NULL AND "metadata"->>'variant' IN ('adult', 'u18');--> statement-breakpoint
CREATE OR REPLACE FUNCTION consent_record_insert_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'consent_record is insert only: % refused', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;--> statement-breakpoint
CREATE TRIGGER consent_record_no_update_delete
  BEFORE UPDATE OR DELETE ON "consent_record"
  FOR EACH ROW EXECUTE FUNCTION consent_record_insert_only();--> statement-breakpoint
CREATE TRIGGER consent_record_no_truncate
  BEFORE TRUNCATE ON "consent_record"
  FOR EACH STATEMENT EXECUTE FUNCTION consent_record_insert_only();--> statement-breakpoint
COMMENT ON TABLE "consent_record" IS 'Consent ledger: one row per consent given or withdrawn, insert only (a trigger refuses update, delete and truncate). The latest row per key wins by seq. Consent text is not stored; it is looked up from consent.json by type and version. Retention: kept as evidence of consent.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."consent_category" IS 'terms, privacy, profile_creation, action, guardian_declaration or adult_declaration.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."decision" IS 'given or withdrawn. A withdrawal is a new row; the row it withdraws is never changed.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."given_by" IS 'self (the person) or guardian (the guardian of a minor, for the minor).';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."variant" IS 'Document variant shown, adult or u18, chosen by the server; null on rows written before it was recorded.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."actor_account_id" IS 'Account that recorded the row, when a person did; null for a service.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."actor_client_id" IS 'Service client that recorded the row, when a service did; null for a person.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."on_behalf_org_id" IS 'Organisation the row was recorded for (an aggregator acting for the person); null otherwise.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."channel" IS 'How the consent was collected: self, link, bulk or voice; null on rows written before it was recorded.';--> statement-breakpoint
COMMENT ON COLUMN "consent_record"."idempotency_key" IS 'Idempotency-Key of the request that wrote the row; null when none was sent.';
