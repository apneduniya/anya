DROP TABLE "event_checkpoints" CASCADE;--> statement-breakpoint
DROP TABLE "events" CASCADE;--> statement-breakpoint
DROP TABLE "outbox" CASCADE;--> statement-breakpoint
DROP TABLE "rule_firings" CASCADE;--> statement-breakpoint
DROP TYPE "public"."event_state";--> statement-breakpoint
DROP TYPE "public"."outbox_status";--> statement-breakpoint
DROP TYPE "public"."platform";