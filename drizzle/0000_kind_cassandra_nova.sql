CREATE TYPE "public"."event_state" AS ENUM('draft', 'announced', 'promoting', 'imminent', 'live', 'wrapping', 'reported', 'archived', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."memory_kind" AS ENUM('preference', 'skill', 'commitment', 'fact', 'correction');--> statement-breakpoint
CREATE TYPE "public"."memory_scope" AS ENUM('private', 'organisers', 'group', 'internal');--> statement-breakpoint
CREATE TYPE "public"."outbox_status" AS ENUM('pending', 'sent', 'failed', 'abandoned');--> statement-breakpoint
CREATE TYPE "public"."platform" AS ENUM('x', 'linkedin', 'instagram', 'whatsapp');--> statement-breakpoint
CREATE TYPE "public"."role" AS ENUM('organiser', 'core', 'member', 'unknown');--> statement-breakpoint
CREATE TYPE "public"."sentiment" AS ENUM('positive', 'neutral', 'negative');--> statement-breakpoint
CREATE TABLE "contacts" (
	"jid" text PRIMARY KEY NOT NULL,
	"push_name" text,
	"role" "role" DEFAULT 'member' NOT NULL,
	"wa_admin" boolean DEFAULT false NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_checkpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid NOT NULL,
	"checkpoint" text NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"fired_at" timestamp with time zone,
	"suppressed_reason" text
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"notion_page_id" text NOT NULL,
	"title" text NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"state" "event_state" DEFAULT 'draft' NOT NULL,
	"hashtag" text,
	"notion_last_edited_time" timestamp with time zone,
	"last_reconciled_at" timestamp with time zone,
	"paused" boolean DEFAULT false NOT NULL,
	"skip_next_reminder" boolean DEFAULT false NOT NULL,
	"force_report" boolean DEFAULT false NOT NULL,
	"suppressed_rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"orphaned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_jid" text NOT NULL,
	"scope" "memory_scope" NOT NULL,
	"kind" "memory_kind" NOT NULL,
	"content" text NOT NULL,
	"source_message_id" uuid NOT NULL,
	"authored_by_jid" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"valid_from" timestamp with time zone DEFAULT now() NOT NULL,
	"valid_to" timestamp with time zone,
	"superseded_by" uuid,
	"confidence" real DEFAULT 1 NOT NULL,
	"forgotten_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mention_handles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mention_id" uuid NOT NULL,
	"handle" text NOT NULL,
	"is_ours" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mentions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid,
	"platform" "platform" NOT NULL,
	"platform_post_id" text NOT NULL,
	"author_handle" text,
	"author_followers" integer,
	"body" text NOT NULL,
	"posted_at" timestamp with time zone,
	"mentions_us" boolean DEFAULT false NOT NULL,
	"used_hashtag" boolean DEFAULT false NOT NULL,
	"sentiment" "sentiment",
	"source_vendor" text NOT NULL,
	"raw_payload" jsonb,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_id" text NOT NULL,
	"sender_jid" text NOT NULL,
	"is_group" boolean NOT NULL,
	"body" text NOT NULL,
	"kind" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"platform" "platform" NOT NULL,
	"target" text NOT NULL,
	"payload" jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" "outbox_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"rule_firing_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rule_firings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_id" text NOT NULL,
	"event_id" uuid,
	"dedupe_key" text NOT NULL,
	"reason" text NOT NULL,
	"state_at_firing" "event_state",
	"fired_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_checkpoints" ADD CONSTRAINT "event_checkpoints_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_subject_jid_contacts_jid_fk" FOREIGN KEY ("subject_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_source_message_id_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_authored_by_jid_contacts_jid_fk" FOREIGN KEY ("authored_by_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mention_handles" ADD CONSTRAINT "mention_handles_mention_id_mentions_id_fk" FOREIGN KEY ("mention_id") REFERENCES "public"."mentions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mentions" ADD CONSTRAINT "mentions_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_jid_contacts_jid_fk" FOREIGN KEY ("sender_jid") REFERENCES "public"."contacts"("jid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_rule_firing_id_rule_firings_id_fk" FOREIGN KEY ("rule_firing_id") REFERENCES "public"."rule_firings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rule_firings" ADD CONSTRAINT "rule_firings_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "event_checkpoints_event_checkpoint_key" ON "event_checkpoints" USING btree ("event_id","checkpoint");--> statement-breakpoint
CREATE INDEX "event_checkpoints_due_idx" ON "event_checkpoints" USING btree ("fired_at","scheduled_for");--> statement-breakpoint
CREATE UNIQUE INDEX "events_notion_page_id_key" ON "events" USING btree ("notion_page_id");--> statement-breakpoint
CREATE INDEX "events_state_starts_idx" ON "events" USING btree ("state","starts_at");--> statement-breakpoint
CREATE INDEX "memories_subject_valid_idx" ON "memories" USING btree ("subject_jid","valid_to");--> statement-breakpoint
CREATE INDEX "memories_scope_idx" ON "memories" USING btree ("scope");--> statement-breakpoint
CREATE UNIQUE INDEX "mention_handles_mention_handle_key" ON "mention_handles" USING btree ("mention_id","handle");--> statement-breakpoint
CREATE INDEX "mention_handles_handle_idx" ON "mention_handles" USING btree ("handle");--> statement-breakpoint
CREATE UNIQUE INDEX "mentions_platform_post_key" ON "mentions" USING btree ("platform","platform_post_id");--> statement-breakpoint
CREATE INDEX "mentions_event_posted_idx" ON "mentions" USING btree ("event_id","posted_at");--> statement-breakpoint
CREATE INDEX "messages_chat_sent_idx" ON "messages" USING btree ("chat_id","sent_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_idempotency_key_key" ON "outbox" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "outbox" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "rule_firings_dedupe_key_key" ON "rule_firings" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "rule_firings_rule_fired_idx" ON "rule_firings" USING btree ("rule_id","fired_at");