CREATE TYPE "public"."role_grant_source" AS ENUM('manual', 'directory_sync');--> statement-breakpoint
CREATE TABLE "directory_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"contact_jid" text NOT NULL,
	"display_name" text,
	"bio" text,
	"socials" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"domain_id" uuid,
	"role_tier_id" uuid,
	"domain_raw" text,
	"role_raw" text,
	"source_system" text NOT NULL,
	"raw_source_data" jsonb,
	"needs_review" boolean DEFAULT false NOT NULL,
	"review_reason" text,
	"last_synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "role_grants" ADD COLUMN "source" "role_grant_source" DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "directory_profiles" ADD CONSTRAINT "directory_profiles_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "directory_profiles" ADD CONSTRAINT "directory_profiles_contact_jid_contacts_jid_fk" FOREIGN KEY ("contact_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "directory_profiles" ADD CONSTRAINT "directory_profiles_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "directory_profiles" ADD CONSTRAINT "directory_profiles_role_tier_id_role_tiers_id_fk" FOREIGN KEY ("role_tier_id") REFERENCES "public"."role_tiers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "directory_profiles_org_contact_key" ON "directory_profiles" USING btree ("organization_id","contact_jid");