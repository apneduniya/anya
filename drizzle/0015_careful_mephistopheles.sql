CREATE TYPE "public"."grant_resource_kind" AS ENUM('memory', 'message');--> statement-breakpoint
CREATE TYPE "public"."grant_subject_kind" AS ENUM('person', 'role', 'group');--> statement-breakpoint
CREATE TABLE "scope_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"resource_kind" "grant_resource_kind" NOT NULL,
	"resource_id" uuid NOT NULL,
	"subject_kind" "grant_subject_kind" NOT NULL,
	"subject_person_jid" text,
	"subject_role_tier_id" uuid,
	"subject_group_jid" text,
	"granted_by_jid" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"reason" text,
	"source" "role_grant_source" DEFAULT 'manual' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scope_grants_subject_exactly_one" CHECK ((
        ("scope_grants"."subject_kind" = 'person' AND "scope_grants"."subject_person_jid" IS NOT NULL AND "scope_grants"."subject_role_tier_id" IS NULL AND "scope_grants"."subject_group_jid" IS NULL)
        OR ("scope_grants"."subject_kind" = 'role' AND "scope_grants"."subject_role_tier_id" IS NOT NULL AND "scope_grants"."subject_person_jid" IS NULL AND "scope_grants"."subject_group_jid" IS NULL)
        OR ("scope_grants"."subject_kind" = 'group' AND "scope_grants"."subject_group_jid" IS NOT NULL AND "scope_grants"."subject_person_jid" IS NULL AND "scope_grants"."subject_role_tier_id" IS NULL)
      ))
);
--> statement-breakpoint
--
-- Hand-edited: drizzle-kit regenerated `ALTER TABLE memories ADD COLUMN
-- embedding` here because migration 0014 added that column via hand-written
-- SQL, which its snapshot never saw. The column already exists, so replaying
-- the ADD would fail the whole migration. Removed rather than made
-- IF NOT EXISTS, so the file states what actually happens instead of quietly
-- tolerating either state.
--
ALTER TABLE "scope_grants" ADD CONSTRAINT "scope_grants_subject_person_jid_contacts_jid_fk" FOREIGN KEY ("subject_person_jid") REFERENCES "public"."contacts"("jid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scope_grants" ADD CONSTRAINT "scope_grants_subject_role_tier_id_role_tiers_id_fk" FOREIGN KEY ("subject_role_tier_id") REFERENCES "public"."role_tiers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scope_grants" ADD CONSTRAINT "scope_grants_granted_by_jid_contacts_jid_fk" FOREIGN KEY ("granted_by_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scope_grants_resource_idx" ON "scope_grants" USING btree ("resource_kind","resource_id","revoked_at");--> statement-breakpoint
CREATE INDEX "scope_grants_person_idx" ON "scope_grants" USING btree ("subject_person_jid","revoked_at");