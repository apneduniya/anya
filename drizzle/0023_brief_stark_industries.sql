CREATE EXTENSION IF NOT EXISTS pgcrypto;--> statement-breakpoint
CREATE TABLE "broker_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"account_name" text NOT NULL,
	"encrypted_secret" text NOT NULL,
	"created_by_jid" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "broker_credentials" ADD CONSTRAINT "broker_credentials_created_by_jid_contacts_jid_fk" FOREIGN KEY ("created_by_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "broker_credentials_scope_account_idx" ON "broker_credentials" USING btree ("scope","account_name","revoked_at");