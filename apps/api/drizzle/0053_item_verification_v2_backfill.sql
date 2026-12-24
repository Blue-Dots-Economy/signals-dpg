-- Custom migration: items is a partitioned parent that Drizzle cannot manage.
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "verified_fields" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
COMMENT ON COLUMN "items"."verified_fields" IS 'Names of the fields the coordinator verified whose value has not changed since; kept in step with item_verification.attributes in the same transaction. Field names only, never values.';--> statement-breakpoint
CREATE OR REPLACE FUNCTION "signals_uuidv7"("at" timestamptz DEFAULT clock_timestamp()) RETURNS uuid
LANGUAGE sql VOLATILE AS $$
  SELECT (
    lpad(to_hex(floor(extract(epoch FROM "at") * 1000)::bigint), 12, '0')
    || '7' || substr(r.hex, 14, 3)
    || substr('89ab', (('x' || substr(r.hex, 17, 1))::bit(4)::int % 4) + 1, 1)
    || substr(r.hex, 18, 15)
  )::uuid
  FROM (SELECT replace(gen_random_uuid()::text, '-', '') AS hex) r
$$;--> statement-breakpoint
COMMENT ON FUNCTION "signals_uuidv7"(timestamptz) IS 'RFC 9562 uuid v7 for the given time (default now), for column defaults and backfills; Postgres before 18 has no uuidv7().';--> statement-breakpoint
UPDATE "item_verification" SET "id" = "signals_uuidv7"("created_at") WHERE "id" IS NULL;--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "id" SET DEFAULT "signals_uuidv7"();--> statement-breakpoint
DELETE FROM "item_verification" v
WHERE NOT EXISTS (
  SELECT 1 FROM "items" i
  WHERE i."item_id" = v."item_id" AND i."item_network" = v."network" AND i."item_domain" = v."domain" AND i."item_type" = v."item_type"
);--> statement-breakpoint
ALTER TABLE "item_verification" ADD CONSTRAINT "item_verification_item_fk" FOREIGN KEY ("item_id", "network", "domain", "item_type") REFERENCES "items" ("item_id", "item_network", "item_domain", "item_type") ON DELETE CASCADE;--> statement-breakpoint
UPDATE "item_verification" v
SET "attributes" = COALESCE((
    SELECT jsonb_object_agg(
      e.key,
      e.value || jsonb_build_object(
        'valid', NOT (e.key = ANY (v."fields_to_check_again")),
        'verified_by', v."verified_by",
        'verified_at', to_char(v."issued_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    )
    FROM jsonb_each(v."attributes") e
  ), '{}'::jsonb),
  "needs_review" = cardinality(v."fields_to_check_again") > 0
WHERE v."record_status" = 'active';--> statement-breakpoint
UPDATE "items" i
SET "verified_fields" = COALESCE((
  SELECT array_agg(e.key ORDER BY e.key COLLATE "C")
  FROM jsonb_each(v."attributes") e
  WHERE (e.value ->> 'valid')::boolean
), '{}'::text[])
FROM "item_verification" v
WHERE v."record_status" = 'active'
  AND i."item_id" = v."item_id" AND i."item_network" = v."network" AND i."item_domain" = v."domain" AND i."item_type" = v."item_type";--> statement-breakpoint
COMMENT ON TABLE "item_verification" IS 'A profile''s verification: one pending or active row per profile, kept in step with items.verification_status and items.verified_fields. Superseded and invalid rows are v1 history, kept until the contract release.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."id" IS 'Row id (uuid v7), fixed for the life of the row. Becomes the primary key in the contract release.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."needs_review" IS 'True when the coordinator has a field to check: a filled verification field with no entry, or an entry whose value changed. Set by every save, never on a read.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."record_status" IS 'pending: not every required field is verified, nothing signed. active: every required field verified and signed. superseded, invalid: v1 rows only.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."attributes" IS 'Per-field state {field: {hash, required, valid, verified_by, verified_at}}: the keyed hash when verified, whether the value still matches, and who ticked it when. Private: never copied to events, logs or the index.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."record_id" IS 'Deprecated: the signed record''s id once signed, else the row id. Kept in step for rollback until the contract release.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."fields_to_check_again" IS 'Deprecated: on an active row, the fields that make needs_review true. Kept in step for rollback until the contract release.';--> statement-breakpoint
COMMENT ON COLUMN "item_verification"."signed_record" IS 'Exactly what the credential service returned for the current signing; empty while pending.';
