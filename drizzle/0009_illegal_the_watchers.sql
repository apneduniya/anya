CREATE TYPE "public"."attachment_status" AS ENUM('stored', 'evicted', 'failed');--> statement-breakpoint
CREATE TABLE "attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_id" uuid NOT NULL,
	"r2_key" text NOT NULL,
	"mime_type" text NOT NULL,
	"file_size" integer,
	"file_name" text,
	"status" "attachment_status" DEFAULT 'stored' NOT NULL,
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"evicted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attachments_r2_key_key" ON "attachments" USING btree ("r2_key");--> statement-breakpoint
CREATE INDEX "attachments_message_idx" ON "attachments" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "attachments_status_captured_idx" ON "attachments" USING btree ("status","captured_at");