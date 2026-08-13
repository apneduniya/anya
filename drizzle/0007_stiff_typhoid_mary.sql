-- Scope pending confirmations to the chat they were raised in.
--
-- Hand-adjusted from the generated version, which emitted a bare
-- `ADD COLUMN "chat_id" text NOT NULL` — that fails outright on any table
-- that already has rows, and this one will have them on a running deployment.
--
-- Existing rows cannot be attributed to a chat after the fact: the column
-- they'd need never existed. They are backfilled with an empty string, which
-- is not a valid JID and therefore matches no lookup — old rows become
-- unfindable rather than findable from the wrong conversation, which is the
-- conservative direction. Any of them still awaiting a reply is additionally
-- marked `expired` so the audit trail says what actually happened to it
-- instead of leaving a row that looks open forever. Nothing is lost in
-- practice: a confirmation's window is ten minutes.
ALTER TABLE "pending_confirmations" ADD COLUMN "chat_id" text;--> statement-breakpoint
UPDATE "pending_confirmations" SET "chat_id" = '' WHERE "chat_id" IS NULL;--> statement-breakpoint
UPDATE "pending_confirmations"
  SET "resolved_at" = now(), "resolved_as" = 'expired'
  WHERE "resolved_at" IS NULL;--> statement-breakpoint
ALTER TABLE "pending_confirmations" ALTER COLUMN "chat_id" SET NOT NULL;--> statement-breakpoint
DROP INDEX "pending_confirmations_contact_open_idx";--> statement-breakpoint
CREATE INDEX "pending_confirmations_contact_open_idx" ON "pending_confirmations" USING btree ("contact_jid","chat_id","resolved_at");
