CREATE TYPE "public"."confirmation_resolution" AS ENUM('approved', 'declined', 'expired', 'consumed');--> statement-breakpoint
CREATE TABLE "pending_confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"contact_jid" text NOT NULL,
	"tool_name" text NOT NULL,
	"description" text NOT NULL,
	"input_snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_as" "confirmation_resolution"
);
--> statement-breakpoint
ALTER TABLE "pending_confirmations" ADD CONSTRAINT "pending_confirmations_contact_jid_contacts_jid_fk" FOREIGN KEY ("contact_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pending_confirmations_contact_open_idx" ON "pending_confirmations" USING btree ("contact_jid","resolved_at");