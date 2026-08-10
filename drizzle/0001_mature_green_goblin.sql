ALTER TABLE "messages" ADD COLUMN "provider_message_id" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "source_vendor" text;--> statement-breakpoint
-- Backfill before enforcing NOT NULL, in case this migration ever runs against a
-- messages table that already has rows (drizzle's generated ALTER ... NOT NULL
-- with no DEFAULT fails outright on a non-empty table). "zaileys" is the only
-- adapter that has ever existed as of this migration, so it is the correct
-- historical value for every pre-existing row, not a placeholder.
UPDATE "messages" SET "source_vendor" = 'zaileys' WHERE "source_vendor" IS NULL;--> statement-breakpoint
ALTER TABLE "messages" ALTER COLUMN "source_vendor" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "raw_payload" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_chat_provider_key" ON "messages" USING btree ("chat_id","provider_message_id");
