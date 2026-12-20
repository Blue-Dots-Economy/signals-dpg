-- Comments the table standard requires (docs/standards/table-standard.md).
-- Drizzle cannot declare comments, so they live in this custom migration.
COMMENT ON TABLE "idempotency_key" IS 'Stored responses for Idempotency-Key retries on create routes; operational, rows expire after 24 h.';--> statement-breakpoint
COMMENT ON COLUMN "idempotency_key"."caller_id" IS 'Authenticated user id, plus the acting organisation id when present.';--> statement-breakpoint
COMMENT ON COLUMN "idempotency_key"."route" IS 'Route name the key was used on; a key is scoped to one route.';--> statement-breakpoint
COMMENT ON COLUMN "idempotency_key"."key" IS 'Idempotency-Key header value sent by the caller.';--> statement-breakpoint
COMMENT ON COLUMN "idempotency_key"."request_hash" IS 'SHA-256 of the canonical request body; a different body with the same key is refused.';--> statement-breakpoint
COMMENT ON COLUMN "idempotency_key"."response_status" IS 'HTTP status of the first successful response.';--> statement-breakpoint
COMMENT ON COLUMN "idempotency_key"."response_body" IS 'Body of the first successful response, replayed on a retry.';--> statement-breakpoint
COMMENT ON COLUMN "idempotency_key"."created_at" IS 'When the first response was stored.';--> statement-breakpoint
COMMENT ON COLUMN "idempotency_key"."expires_at" IS 'After this time the row is ignored and may be deleted.';
