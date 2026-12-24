ALTER TABLE "item_verification" ALTER COLUMN "id" SET DEFAULT signals_uuidv7();--> statement-breakpoint
ALTER TABLE "item_verification" ALTER COLUMN "id" SET NOT NULL;