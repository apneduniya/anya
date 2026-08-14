CREATE TABLE "group_participants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_jid" text NOT NULL,
	"contact_jid" text NOT NULL,
	"is_admin" boolean DEFAULT false NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"left_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "scope_group_jid" text;--> statement-breakpoint
ALTER TABLE "role_tiers" ADD COLUMN "rank" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "group_participants" ADD CONSTRAINT "group_participants_contact_jid_contacts_jid_fk" FOREIGN KEY ("contact_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "group_participants_group_contact_key" ON "group_participants" USING btree ("group_jid","contact_jid");--> statement-breakpoint
CREATE INDEX "group_participants_contact_active_idx" ON "group_participants" USING btree ("contact_jid","left_at");--> statement-breakpoint
CREATE INDEX "memories_scope_group_idx" ON "memories" USING btree ("scope","scope_group_jid");--> statement-breakpoint
CREATE INDEX "role_tiers_org_rank_idx" ON "role_tiers" USING btree ("organization_id","rank");--> statement-breakpoint
--
-- Hand-added backfill (plan 0001 Phase 2). Generated migrations do not know
-- about data, and the CHECK constraint below rejects every existing
-- `scope = 'group'` row until they carry a JID.
--
-- The value is derived, not guessed: every memory has a mandatory
-- `source_message_id`, and that message's `chat_id` IS the group it was said
-- in. So each historical row is assigned the exact group it actually came
-- from rather than a default "main group", which would have silently made
-- cross-group leakage permanent for existing data while fixing it only for
-- new writes.
--
UPDATE "memories" AS m
SET "scope_group_jid" = msg."chat_id"
FROM "messages" AS msg
WHERE msg."id" = m."source_message_id"
  AND m."scope" = 'group'
  AND m."scope_group_jid" IS NULL
  AND msg."is_group" = true;--> statement-breakpoint
--
-- Any `group` row whose source message was NOT a group message is a
-- contradiction that predates the constraint (it could only arise from a
-- hand-written row or an older code path). Demote rather than delete: the
-- fact stays, at the narrowest scope its subject can still see, instead of
-- vanishing or blocking the migration.
--
UPDATE "memories"
SET "scope" = 'private'
WHERE "scope" = 'group' AND "scope_group_jid" IS NULL;--> statement-breakpoint
--
-- Hand-added (plan 0001 §6b). Every pre-existing tier lands on the column
-- default of 100, which would make them all mutually unassignable under the
-- strictly-below rule — correct but useless. Space the known seed slugs onto
-- the agreed ladder; anything an organization invented keeps 100 and is
-- ranked deliberately by a human afterwards.
--
-- Lower is more senior. Gaps of 10 leave room to slot a tier between two
-- existing ones without renumbering.
--
UPDATE "role_tiers" SET "rank" = 0  WHERE "slug" = 'creator';--> statement-breakpoint
UPDATE "role_tiers" SET "rank" = 10 WHERE "slug" IN ('org_lead', 'top_lead');--> statement-breakpoint
UPDATE "role_tiers" SET "rank" = 20 WHERE "slug" = 'domain_lead';--> statement-breakpoint
UPDATE "role_tiers" SET "rank" = 30 WHERE "slug" = 'core';--> statement-breakpoint
UPDATE "role_tiers" SET "rank" = 40 WHERE "slug" = 'member';--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_group_scope_has_jid" CHECK (("memories"."scope" = 'group') = ("memories"."scope_group_jid" IS NOT NULL));